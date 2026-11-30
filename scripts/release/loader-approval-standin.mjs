// Live-host rehearsal of the REAL Orca dev-plugin approval mechanism (first
// proven on 1.4.280, target host now 1.4.281)
// with a throwaway stand-in id (local.cingcing-loader-standin). It must never
// touch the production local.cingcing registration: the stand-in's own id is
// used, its folders live in the lab, and the production entry is captured
// before/after and asserted unchanged. Proves the approval-boundary mechanics:
// fingerprint identity is bound to folder+content, an UNAPPROVED dev load
// leaves a "pending" (not running) registration, approve-flag activates it,
// reload/plugin-restart recover the worker, and unload always works. It does
// NOT prove formal registration of a real Cingcing package: that stays in the
// cutover window with the production id (task boundary).
//
//   loader-approval-standin.mjs <lab> <report.json>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
const [lab, report] = process.argv.slice(2);
assert.ok(lab && report, "usage: loader-approval-standin.mjs <lab> <report.json>");
assert.match(lab, /^\/private\/tmp\/[\w.-]+$/);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(args) {
  try {
    const stdout = execFileSync(cli, [...args, "--json"], { encoding: "utf8", maxBuffer: 4194304, stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (e) {
    const stdout = String(e.stdout ?? "");
    try { return { code: e.status, json: JSON.parse(stdout) }; } catch { return { code: e.status, json: null, stdout }; }
  }
}
const plugins = () => run(["plugin", "list"]).json.result.plugins;
const standin = () => plugins().filter((p) => p.pluginKey === "local.cingcing-loader-standin");
const production = () => plugins().filter((p) => p.pluginKey === "local.cingcing").map((p) => ({ pluginKey: p.pluginKey, consentFingerprint: p.consentFingerprint, status: p.status, isDev: p.isDev, devChangeCount: p.devChangeCount, execution: p.execution }));

const manifest = {
  $schema: "https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json",
  manifestVersion: 2,
  execution: "trusted-worker",
  id: "cingcing-loader-standin",
  name: "Cingcing loader boundary stand-in",
  version: "0.1.0",
  description: "Throwaway stand-in used only to rehearse the Orca dev-plugin approval boundary; never registered as Cingcing.",
  license: "MIT",
  engines: { orca: ">=1.4.248" },
  pluginApi: 1,
  main: "main.mjs",
  capabilities: [
    { kind: "workspace:read" }, { kind: "agent:read" }, { kind: "terminal:read" },
    { kind: "terminal:send" }, { kind: "agent:launch" }, { kind: "workspace:write" },
    { kind: "secrets:own" },
  ],
};
const mainMjs = "export default async function activate() {}\nexport async function deactivate() {}\n";
const pkg = { name: "cingcing-loader-standin", version: "0.1.0", type: "module", private: true };
function writeStandIn(dir, { marker = "a" } = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "orca-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(dir, "main.mjs"), mainMjs + `// stand-in ${marker}\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}

const out = { time: new Date().toISOString(), lab, steps: [] };
const productionBefore = production();
assert.equal(productionBefore.length, 1, "expected the production Cingcing registration");
out.productionBefore = productionBefore;
const step = (name, data) => { out.steps.push({ name, ...data }); console.log(JSON.stringify({ name, ...data })); };

const dirA = join(lab, "standin-a"), dirB = join(lab, "standin-b"), dirC = join(lab, "standin-c"), dirD = join(lab, "standin-d");
writeStandIn(dirA);
cpSync(dirA, dirB, { recursive: true });             // byte-identical, different path
writeStandIn(dirC, { marker: "different-content" }); // content differs
cpSync(dirA, dirD, { recursive: true });             // duplicate-id probe copy
const loadedDirs = [];
try {
  step("validate", { valid: run(["plugin", "validate", dirA]).json?.result?.valid });
  const inspectA = run(["plugin", "inspect", dirA]);
  const inspectB = run(["plugin", "inspect", dirB]);
  step("inspect", { contentHashA: inspectA.json?.result?.contentHash, contentHashB: inspectB.json?.result?.contentHash, sameContent: inspectA.json?.result?.contentHash === inspectB.json?.result?.contentHash, fileCount: inspectA.json?.result?.fileCount });
  assert.ok(inspectA.json?.result?.valid);

  // Identity probes: a load is either gated (first time this folder+content is
  // seen: approval_required + a "pending" registration) or already consented
  // (a previous run approved the very same folder+content and the consent
  // survived the unload — itself a boundary finding worth recording).
  const probe = async (label, dir) => {
    const load = run(["plugin", "dev", "load", dir]);
    const fp = load.json?.error?.data?.approvalFingerprint;
    loadedDirs.push(dir);
    const reg = standin();
    if (load.json?.ok && ["already-approved", "approve-flag"].includes(load.json?.result?.approval)) {
      step(label, { consentPersistedAcrossUnload: true, exit: load.code, approval: load.json?.result?.approval, registrations: reg.length, status: reg[0]?.status });
      assert.equal(reg.length, 1);
      assert.ok(["idle", "running"].includes(reg[0].status), "consented load must be active, not pending");
      const unload = run(["plugin", "dev", "unload", dir]);
      loadedDirs.pop();
      step(label + "-unload", { exit: unload.code, ok: unload.json?.ok, registrationsAfter: standin().length });
      assert.equal(standin().length, 0);
      return { fp: null, consented: true };
    }
    step(label, { exit: load.code, errorCode: load.json?.error?.code, fingerprint: fp, contentIdentity: load.json?.error?.data?.contentIdentity, registrations: reg.length, registrationStatus: reg[0]?.status });
    assert.equal(load.json?.error?.code, "approval_required");
    assert.match(String(fp), /^ap1-[0-9a-f]{32}$/);
    assert.equal(reg.length, 1);
    assert.equal(reg[0].status, "pending", "an unapproved dev load registers as pending, not running");
    const unload = run(["plugin", "dev", "unload", dir]);
    loadedDirs.pop();
    step(label + "-unload", { exit: unload.code, ok: unload.json?.ok, registrationsAfter: standin().length });
    assert.equal(standin().length, 0, "unloading a pending registration must always work");
    return { fp, consented: false };
  };
  const a = await probe("load-unapproved-A", dirA);
  const b = await probe("load-same-bytes-different-dir", dirB);
  const c = await probe("load-different-content", dirC);
  const fpA = a.fp, fpB = b.fp, fpC = c.fp;
  step("fingerprint-identity", { fpA, fpB, fpC, sameBytesDifferentDirDiffers: fpB != null && fpB !== fpA, differentContentDiffers: fpC != null && fpC !== fpA && fpC !== fpB, aConsentPersisted: a.consented });
  if (fpB != null) assert.notEqual(fpB, fpA, "same bytes in a different folder must change the dev content identity");
  if (fpC != null) assert.ok(fpC !== fpA && fpC !== fpB);

  // Lifecycle on A.
  const loadA = run(["plugin", "dev", "load", dirA]);
  loadedDirs.push(dirA);
  step("load-A", { ok: loadA.json?.ok, errorCode: loadA.json?.error?.code, registrations: standin().length, status: standin()[0]?.status });
  if (a.consented) {
    assert.ok(loadA.json?.ok, "consented reload must load without a new approval");
  } else {
    assert.equal(standin()[0]?.status, "pending");
    assert.match(String(fpA), /^ap1-/);
    const approve = run(["plugin", "dev", "load", dirA, "--approve", fpA]);
    step("approve-A", { exit: approve.code, ok: approve.json?.ok, approval: approve.json?.result?.approval, status: approve.json?.result?.plugin?.status, isDev: approve.json?.result?.plugin?.isDev });
    assert.equal(approve.json?.result?.approval, "approve-flag");
  }
  // A stand-in without contributions reports "idle" once approved (its worker
  // only starts on first use); a contribution-bearing plugin reports "running".
  // Both are approved-and-loaded states.
  const loaded = () => ["idle", "running"].includes(standin()[0]?.status);
  let reg = standin();
  step("registered-after-approve", { registrations: reg.length, status: reg[0]?.status, capabilities: reg[0]?.capabilities?.length });
  assert.equal(reg.length, 1);
  assert.ok(loaded(), "approved plugin must be loaded (idle or running), not pending");

  const reload = run(["plugin", "dev", "reload", dirA]);
  reg = standin();
  step("reload-A", { exit: reload.code, ok: reload.json?.ok, status: reg[0]?.status, devChangeCount: reg[0]?.devChangeCount });
  assert.ok(loaded(), "plugin must stay loaded across a dev reload");

  const restartsBefore = reg[0]?.restarts ?? 0;
  const restart = run(["plugin", "restart", "local.cingcing-loader-standin"]);
  for (let i = 0; i < 50 && !loaded(); i++) await sleep(200);
  reg = standin();
  step("plugin-restart", { exit: restart.code, ok: restart.json?.ok, statusAfter: reg[0]?.status, restartsBefore, restartsAfter: reg[0]?.restarts });
  assert.ok(loaded(), "plugin must come back after plugin restart");

  // Duplicate-id probe: a second folder with the SAME id while A is running.
  const dup = run(["plugin", "dev", "load", dirD]);
  loadedDirs.push(dirD);
  reg = standin();
  const dupFp = dup.json?.error?.data?.approvalFingerprint ?? dup.json?.result?.approval;
  step("duplicate-id-probe", { exit: dup.code, errorCode: dup.json?.error?.code, fingerprint: dupFp, registrations: reg.length, statuses: reg.map((p) => p.status) });
  out.duplicateIdFinding = {
    whileStandinApprovedAndLoaded: dup.json?.error?.code === "approval_required"
      ? "the registry keys dev folders by pluginKey in a single slot: loading a second folder with the same id REPLACED the approved registration and knocked it back to pending, gated on the new folder's own fingerprint"
      : String(dup.json?.error?.code ?? dup.code),
    productionImplication: "an unapproved load attempt of a real candidate while production local.cingcing is loaded would itself degrade the production registration to pending; unload the old root BEFORE loading any new folder with the same id (the R8..R13 cutover order)",
    note: "observed with stand-in folders only; the production id was never attempted",
  };
} finally {
  for (const dir of [...loadedDirs].reverse()) {
    const u = run(["plugin", "dev", "unload", dir]);
    step("cleanup-unload", { dir, exit: u.code, ok: u.json?.ok, remaining: standin().length });
  }
  for (const dir of [dirA, dirB, dirC, dirD]) {
    if (run(["plugin", "dev", "unload", dir]).code === 0) step("cleanup-unload-extra", { dir, remaining: standin().length });
  }
  assert.equal(standin().length, 0, "stand-in must be fully unloaded");
  const productionAfter = production();
  step("production-untouched", { unchanged: JSON.stringify(productionAfter) === JSON.stringify(productionBefore) });
  assert.deepEqual(productionAfter, productionBefore, "the production Cingcing registration must be unchanged");
}
out.time = new Date().toISOString();
writeFileSync(report, JSON.stringify(out, null, 2) + "\n", { mode: 0o600, flag: "wx" });
console.log("STANDIN OK " + report);
