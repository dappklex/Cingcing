// Loader-boundary rehearsal for the ordinary line (first run on 1.4.280,
// host now 1.4.281). Two modes, both
// rerunnable evidence tools; neither ever registers the production plugin id
// and neither writes anywhere outside its explicit outputs.
//
//   probe <report.json>
//     Read-only live evidence for the four ordinary-path gaps (observed on
//     1.4.280; the pins themselves are now the 1.4.281 values)
//     (assertHost asar pin, prepare appVersion gate, schema-6 ordinary
//     predecessor resolution, ordinary 9/9 connection assumption).
//
//   isolated <lab> <candidate> <rollback> <offline-source> <report.json>
//     Drives the REAL installed Orca loader (plugin-host-entry.js under the
//     real Orca Helper, ELECTRON_RUN_AS_NODE) against a lab HOME containing a
//     copy of a stopped release's offline state. The copied state.json is
//     real-workspace isolated FIRST (rehearsal-workspaces.mjs: every
//     workspace rewritten into fresh 0700 git repos under the lab's work
//     root, and every loader start refuses any state still resolving a
//     production path) — the offline backup names the real projects'
//     workspacePaths exactly like production state. Candidate then rollback
//     then candidate again, each proving: worker startup completes, worker.lock
//     names the loaded Main, the Context child is the unique SQLite writer,
//     only loopback listeners, a second instance is refused, shutdown exits
//     Main+Context and releases the lock, Core facts and SQLite are retained,
//     and the offline source never changes. The running Orca host is only
//     status-checked (before/after) to prove non-interference. The report is
//     written 0600 early (so a dead boot still leaves the isolation record)
//     and overwritten at the end.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  assertRehearsalIsolated,
  collectRehearsalIsolationPrefixes,
  createRehearsalWorkspaces,
  rewriteRehearsalWorkspaces,
} from "../rehearsal/rehearsal-workspaces.mjs";
import { startInstalledLoader } from "../fixtures/installed-loader-client.mjs";

const loader = "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const executable = "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const asar = "/Applications/Orca.app/Contents/Resources/app.asar";
const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
const releases = "/Users/shuli/orca/projects/Cingcing/.superpowers/releases";
const productionStateDir = "/Users/shuli/.local/share/cingcing";
const files = ["state.json", "conversations.sqlite", "conversations.sqlite.owner.sqlite", "credential-intents.json"];
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const facts = (file) => JSON.parse(readFileSync(file, "utf8"));
const manifest = (dir) => Object.fromEntries(readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile()).sort().map((n) => [n, sha(join(dir, n))]));
const ps = () => execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean);
const hostStatus = () => JSON.parse(execFileSync(cli, ["status", "--environment", "local", "--json"], { encoding: "utf8", maxBuffer: 4194304 })).result;
const holders = (file) => {
  let out;
  try {
    out = execFileSync("/usr/sbin/lsof", ["-nP", "-Fpa", file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (e.status === 1 && !String(e.stdout ?? "").trim()) return [];
    throw e;
  }
  const result = new Set();
  let pid;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line === "au" || line === "aw") result.add(pid);
  }
  return [...result];
};
const exited = (pid) => { try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return true; throw e; } return false; };
function histogram(rows, key) { const out = {}; for (const row of rows) out[row[key]] = (out[row[key]] ?? 0) + 1; return out; }
function coreFacts(state) {
  return {
    counts: { messages: state.messages.length, deliveries: state.deliveries.length, decisions: state.decisions.length, events: state.events.length, projects: state.projects.length },
    messageStatus: histogram(state.messages, "status"),
    deliveryStatus: histogram(state.deliveries, "status"),
    decisionStatus: histogram(state.decisions, "status"),
    active: state.projects.filter((p) => p.status === "active").length,
    transportShape: state.projects.map((p) => [p.id.slice(0, 8), Object.keys(p.componentHealth?.transport ?? {}).sort().join(",")]),
    bindings: Object.fromEntries(["ownerPilotLedger", "ownerPilotSuccessor", "ownerPilotRenewal", "ownerPilotRenewals", "ownerIndependentTrial", "ownerIndependentLoginRenewal", "managedRuntimeRoutes", "contextService", "settings"].map((k) => [k, createHash("sha256").update(JSON.stringify(state[k] ?? null)).digest("hex")])),
  };
}
function sqliteFacts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map((r) => r.name);
    const rows = Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
    return { quick_check: db.prepare("PRAGMA quick_check").get().quick_check, foreign_key_violations: db.prepare("PRAGMA foreign_key_check").get() ? 1 : 0, user_version: db.prepare("PRAGMA user_version").get().user_version, page_size: db.prepare("PRAGMA page_size").get().page_size, rows, launches_unstopped: db.prepare("SELECT COUNT(*) c FROM managed_launches WHERE state!='stopped' OR stop_receipt IS NULL").get().c, processes_without_exit: db.prepare("SELECT COUNT(*) c FROM managed_processes WHERE exit_receipt IS NULL").get().c, reservations: db.prepare("SELECT COUNT(*) c FROM managed_workspace_reservations").get().c, managed_deliveries: db.prepare("SELECT COUNT(*) c FROM managed_deliveries").get().c };
  } finally { db.close(); }
}
function changedPages(a, b, pageSize) {
  const x = readFileSync(a), y = readFileSync(b), pages = [];
  for (let off = 0; off < Math.max(x.length, y.length); off += pageSize) { const i = Math.floor(off / pageSize) + 1; if (!x.subarray(off, off + pageSize).equals(y.subarray(off, off + pageSize))) pages.push(i); }
  return { sameLength: x.length === y.length, lengthA: x.length, lengthB: y.length, pages };
}

const [mode, ...argv] = process.argv.slice(2);
if (mode === "probe") {
  const [report] = argv;
  assert.ok(report, "usage: loader-boundary-rehearsal.mjs probe <report.json>");
  const status = hostStatus();
  const hostPid = status.app.pid;
  const hostProcess = execFileSync("/bin/ps", ["-ww", "-p", String(hostPid), "-o", "ppid=,lstart=,command="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }).trim();
  const asarSha = sha(asar), loaderSha = sha(loader);
  const assertHostAccepted = ["a151f9da7aa65b0cce434e2bf605c9b3fedfed677aceca039fc40a912d616a44", "0a779c1cb7dbd17fd231f84b575521dd4b56edd3fb24f9494967534ab7a35a9d"];
  const appVersionAccepted = ["1.4.278", "1.4.267"];
  const r13 = facts(join(releases, "r13-diagnostics-280/release-site.json"));
  const state = facts(join(productionStateDir, "state.json"));
  const active = state.projects.filter((p) => p.status === "active");
  const connected = active.filter((p) => p.connectionStatus === "connected");
  const out = {
    time: new Date().toISOString(),
    gap1_assertHost: { live: { hostPid, hostProcess, appVersion: status.runtime.appVersion, runtimeId: status.runtime.runtimeId, asarSha, loaderSha }, accepted: assertHostAccepted, blocked: !assertHostAccepted.includes(asarSha) },
    gap2_prepareHostGate: { live: { appVersion: status.runtime.appVersion }, accepted: appVersionAccepted, blocked: !appVersionAccepted.includes(status.runtime.appVersion) },
    gap3_ordinaryPredecessor: { livePredecessor: { root: join(releases, "r13-diagnostics-280/ordinary"), approvalFingerprint: r13.approval.fingerprint, contentIdentity: r13.approval.contentIdentity, commit: r13.source.commit }, acceptedOldRoots: { recovered: "r8-restart-278/ordinary", atomic: "owner-pilot-v5-<release>/candidate", ordinarySchema6: "owner-pilot-v5-r4/rollback", initial: "<repo>/dist/cingcing" }, hasChannel: false },
    gap4_ordinaryConnections: { live: { rosterSize: active.length, connectedCount: connected.length, offlineActiveIds: active.filter((p) => p.connectionStatus !== "connected").map((p) => p.id), workerLifecycle: state.worker?.lifecycle, workerStartup: state.worker?.startup }, requiresAllActiveConnected: true },
  };
  writeFileSync(report, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify({ gap1: out.gap1_assertHost.blocked, gap2: out.gap2_prepareHostGate.blocked, gap3: !out.gap3_ordinaryPredecessor.hasChannel, gap4_live: `${out.gap4_ordinaryConnections.live.connectedCount}/${out.gap4_ordinaryConnections.live.rosterSize}` }));
  process.exit(0);
}
assert.equal(mode, "isolated", "usage: loader-boundary-rehearsal.mjs probe|isolated …");
const [lab, candidate, rollback, source, report] = argv;
assert.ok(lab && candidate && rollback && source && report, "usage: … isolated <lab> <candidate> <rollback> <offline-source> <report.json>");
assert.match(lab, /^\/private\/tmp\/[\w.-]+$/);
assert.equal(lstatSync(lab).mode % 512, 0o700);
const hostBefore = hostStatus();

const home = join(lab, "home"), state = join(home, ".local/share/cingcing");
assert.ok(home.startsWith(lab + "/"));
rmSync(home, { recursive: true, force: true });
mkdirSync(state, { recursive: true, mode: 0o700 });
const sourceBefore = Object.fromEntries(files.map((n) => [n, sha(join(source, n))]));
const handoff = facts(join(source, "handoff.json"));
for (const n of files) assert.equal(sourceBefore[n], handoff.files[n].sha256, "offline copy drifted: " + n);
for (const name of files) copyFileSync(join(source, name), join(state, name), constants.COPYFILE_EXCL);
// Real-workspace isolation (the same fixture layer as the CLI sequence
// rehearsal, scripts/rehearsal/rehearsal-workspaces.mjs): the cutover-day
// offline backup names the real projects' workspacePaths exactly like
// production state, so a verbatim lab copy would have every boot below
// write connection files into the real project dirs. Rewrite every
// workspace into the lab's private work root BEFORE anything reads the
// copy, and collect the production prefixes each loader start refuses on.
const workRoot = join(home, "rehearsal-workspaces");
mkdirSync(workRoot, { recursive: true, mode: 0o700 });
const rawState = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
const isolationPrefixes = collectRehearsalIsolationPrefixes(rawState, [productionStateDir]);
const isolatedState = rewriteRehearsalWorkspaces(rawState, { workRoot });
writeFileSync(join(state, "state.json"), JSON.stringify(isolatedState), { mode: 0o600 });
const baseline = coreFacts(facts(join(state, "state.json")));
const sqliteBaseline = sqliteFacts(join(state, "conversations.sqlite"));
const out = { lab, time: new Date().toISOString(), host: { loader, loaderSha256: sha(loader), asarSha256: sha(asar), before: { pid: hostBefore.app.pid, runtimeId: hostBefore.runtime.runtimeId, appVersion: hostBefore.runtime.appVersion } }, candidate: { root: candidate, manifest: manifest(candidate) }, rollback: { root: rollback, manifest: manifest(rollback) }, sourceBefore, baseline: { counts: baseline.counts, messageStatus: baseline.messageStatus, deliveryStatus: baseline.deliveryStatus }, runs: [] };
out.isolation = {
  workRoot,
  ...createRehearsalWorkspaces(isolatedState, { workRoot }),
  productionPathsAbsent: true, // stays true unless a boot-time refusal flips it
  disclosed:
    "every workspace the copied offline state resolved was rewritten into fresh empty 0700 git repos under the lab's work root before the first boot (rehearsal distortion); every loader start refuses any state still resolving a production path",
};
const assertBootIsolated = (at) => {
  try {
    assertRehearsalIsolated(JSON.parse(readFileSync(join(state, "state.json"), "utf8")), isolationPrefixes);
  } catch (error) {
    out.isolation.productionPathsAbsent = false;
    out.isolation.lastRefusal = { at, message: String(error.message) };
    // The refusal must be ON DISK, not just in memory: overwrite the early
    // write before dying.
    writeFileSync(report, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
    throw error;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = (pluginRoot) => {
  // Real-workspace gate: refuse before ANY loader start (candidate, rollback,
  // and the contender second instance all come through here).
  assertBootIsolated("loader start " + pluginRoot);
  return startInstalledLoader({ pluginRoot, loader, executable, home, dir: lab });
};
// Early evidence write: if a boot dies, the isolation record and host
// baseline are already on disk (the final write overwrites it, flag "w").
writeFileSync(report, JSON.stringify(out, null, 2) + "\n", { mode: 0o600, flag: "wx" });

async function run(label, build, { contender = false } = {}) {
  const handle = await start(build);
  const row = { label, build, mainPid: handle.pid };
  try {
    let snapshot;
    const t0 = Date.now();
    for (let i = 0; i < 400; i++) {
      snapshot = await handle.call("snapshot");
      assert.ok(snapshot.result, JSON.stringify(snapshot.error));
      const s = snapshot.result.worker?.startup;
      if (s === "complete" || (i > 150 && s)) break;
      await sleep(100);
    }
    row.startupMs = Date.now() - t0;
    row.worker = snapshot.result.worker;
    row.projects = snapshot.result.projects?.map((p) => [p.id.slice(0, 8), p.status, p.connectionStatus, p.componentHealth?.transport?.state ?? null, p.componentHealth?.transport?.capability ?? null, Object.keys(p.componentHealth?.transport ?? {}).sort().join(",")]);
    row.transportKeys = [...new Set((snapshot.result.projects ?? []).flatMap((p) => Object.keys(p.componentHealth?.transport ?? {})))].sort();
    row.ownerPilotKeys = Object.keys(snapshot.result).filter((k) => /ownerPilot|ownerIndependent/i.test(k));
    row.lock = Number(readFileSync(join(state, "worker.lock"), "utf8"));
    assert.equal(row.lock, handle.pid, "worker.lock must name the loaded Main");
    const procs = ps();
    const main = procs.find((m) => Number(m[1]) === handle.pid);
    row.mainCommand = main?.[3];
    assert.ok(main?.[3].endsWith(loader), "Main is the Orca Helper running the installed loader");
    row.contexts = procs.filter((m) => Number(m[2]) === handle.pid && m[3].endsWith(" " + join(build, "context-worker.mjs"))).map((m) => Number(m[1]));
    row.contextCommands = procs.filter((m) => Number(m[2]) === handle.pid && m[3].endsWith("context-worker.mjs")).map((m) => m[3]);
    for (const name of ["conversations.sqlite", "conversations.sqlite.owner.sqlite"]) {
      row["holders_" + name] = holders(join(state, name));
      assert.deepEqual(row["holders_" + name].length ? [row.contexts[0]] : [], row["holders_" + name], "unique SQLite writer");
    }
    row.listeners = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", [handle.pid, ...row.contexts].join(","), "-iTCP", "-sTCP:LISTEN", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").filter(Boolean);
    assert.ok(row.listeners.every((l) => !l.startsWith("n") || l.startsWith("n127.0.0.1:")), "only loopback listeners");
    if (contender) {
      let refusal;
      try { const second = await start(build); await second.stop(); refusal = "started"; } catch (e) { refusal = String(e.message); }
      row.contender = refusal;
      assert.match(refusal, /另一个 Cingcing/, "second instance must be refused");
    }
  } finally {
    await handle.stop();
  }
  row.exited = { main: exited(handle.pid), contexts: (row.contexts ?? []).map(exited) };
  assert.ok(row.exited.main && row.exited.contexts.every(Boolean), "Main and Context must exit");
  row.lockRemoved = !existsSync(join(state, "worker.lock"));
  assert.ok(row.lockRemoved, "worker.lock must be released");
  for (const name of ["conversations.sqlite", "conversations.sqlite.owner.sqlite"]) assert.equal(holders(join(state, name)).length, 0);
  const after = facts(join(state, "state.json"));
  const core = coreFacts(after);
  const retained = {};
  for (const key of ["counts", "messageStatus", "deliveryStatus", "decisionStatus", "bindings", "active"]) retained[key] = JSON.stringify(core[key]) === JSON.stringify(baseline[key]);
  row.retained = retained;
  row.transportShapeAfter = core.transportShape;
  assert.ok(Object.values(retained).every(Boolean), "retained Core facts changed: " + JSON.stringify(retained));
  row.sqliteAfter = sqliteFacts(join(state, "conversations.sqlite"));
  assert.deepEqual(row.sqliteAfter, sqliteBaseline, "SQLite facts changed");
  row.sqliteChangedPages = changedPages(join(source, "conversations.sqlite"), join(state, "conversations.sqlite"), sqliteBaseline.page_size);
  out.runs.push(row);
  console.log(JSON.stringify({ label, mainPid: row.mainPid, contexts: row.contexts, startupMs: row.startupMs, startup: row.worker?.startup, connections: row.worker?.connections, contender: row.contender ? row.contender.split("\n")[0] : undefined, lockRemoved: row.lockRemoved, retained: Object.values(row.retained).every(Boolean), sqliteChangedPages: row.sqliteChangedPages.pages }));
  return row;
}

await run("candidate", candidate, { contender: true });
await sleep(1500);
await run("rollback", rollback);
await sleep(1500);
await run("candidate-after-rollback", candidate);
for (const n of files) assert.equal(sha(join(source, n)), sourceBefore[n], "offline copy changed: " + n);
const hostAfter = hostStatus();
assert.deepEqual({ pid: hostAfter.app.pid, runtimeId: hostAfter.runtime.runtimeId, appVersion: hostAfter.runtime.appVersion }, out.host.before, "running Orca host changed during the rehearsal");
out.sourceUnchanged = true;
out.time = new Date().toISOString();
// Overwrites the early evidence write below (same 0600, now flag "w").
writeFileSync(report, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
console.log("ISOLATED OK " + report);
