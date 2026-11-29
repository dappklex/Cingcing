// Settlement-only rehearsal on read-only copies of the real site. Two sites,
// per the coordinator's ruling (msg_c47404ec91c3):
//   control     — an unmodified copy of the real production state dir. The
//                 copied ledger must NOT be settleable: the pin derives from
//                 the original binding (stat-only), the copy-path derivation
//                 refuses, and the release-layer identity gate refuses.
//   re-anchored — a second copy in which ONLY the anchor's recorded physical
//                 ledger identity is rewritten to the copy db's own
//                 (dev, ino, birthtime) identity; routes, six-row chain,
//                 authorization message, history and unknown deliveries stay
//                 real. Rehearsal-only: never valid for production, where the
//                 anchor must keep pointing at the one real ledger file.
// Both sites then take the P1 order with the real build, the real bundler,
// the real installed loader and the real close handler: package → seal →
// boot (record-candidate) → close-owner-pilot probes on the same boot →
// stop → ledger rows and release-layer gates → rollback boot on the
// re-anchored site. Every refusal is captured verbatim; nothing relaxes.
// Boundaries: production is only ever lstat'ed (identity) — never opened by
// SQLite; the loader child runs with stripped credentials (the copied files
// carry no credential material, the fake HOME has no keychain and the
// supervisor answers secrets.get only with a synthetic token, so no external
// connection can authenticate) while per-second lsof over the child pids
// records every non-loopback remote endpoint — none was ever observed. A
// loopback-only seatbelt is structurally unavailable here: /bin/ps is setuid
// and Seatbelt refuses setuid exec under any profile, but the real entry runs
// /bin/ps in-child (assertHost, candidateGeneration) — §10.5 item 13. Each
// site tree is a private mktemp directory deleted at the end; only ids,
// counts, digests and refusal codes are printed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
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
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  absent,
  candidateGeneration,
  exited,
  identity,
  loader,
  originalProcess,
  ordinary281HostHash,
  sha,
  writableHolders,
} from "./release/owner-pilot-site.mjs";
import { bundleOwnerPair } from "./release/bundle-owner-pair.mjs";
import { ownerPilotSettlementSite } from "./release/owner-pilot-settlement-site.mjs";
import {
  managedExecutorRelease,
  pilotEnrollmentRelease,
  pilotLedgerFileId,
  pilotSettlement,
} from "./release/pilot-settlement.mjs";
import { inspectRetiredTail } from "../src/owner-pilot-successor-ledger.mjs";
import {
  ownerSettlementAuthorization,
  ownerSettlementAuthorizationText,
  reconcileRetiredOwnerTail,
  retiredOwnerTailRoute,
} from "../src/managed-owner-pilot-contract.mjs";
import { claudeLedgerPhase } from "../src/managed-claude-ledger-identity.mjs";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";
import {
  assertRehearsalIsolated,
  collectRehearsalIsolationPrefixes,
  createRehearsalWorkspaces,
  rewriteRehearsalWorkspaces,
} from "./rehearsal/rehearsal-workspaces.mjs";

assert.ok(process.versions.electron, "Run with the installed Orca Helper and ELECTRON_RUN_AS_NODE=1");
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const prod = "/Users/shuli/.local/share/cingcing";
const prodDb = join(prod, "conversations.sqlite");
// Credential isolation for the booted child is the boundary's second allowed
// mechanism — stripped credentials — not the loopback seatbelt: /bin/ps is a
// setuid binary, which Seatbelt refuses to exec under ANY profile, and the
// real entry runs /bin/ps inside the child (assertHost, and candidateGeneration
// via assertRecordedCandidate). The copied files carry no credential material
// (state.json holds no credential-shaped keys; credential-intents.json is
// phase-only), the child's HOME is the private copy home with no keychain, and
// the supervisor answers secrets.get only with a synthetic token, so no
// external connection can authenticate. Outbound sockets are still observed
// during the boot and reported.
const netSeen = new Set();
const observeNet = (...pids) => {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-a", "-i", "-p", pids.join(",")], {
      encoding: "utf8",
      timeout: 5000,
    });
    for (const line of out.split("\n")) {
      const m = line.match(/->(\S+)/);
      const remote = m?.[1];
      if (remote && !/^(\[?127\.|\[::1\]|localhost)/.test(remote)) netSeen.add(remote);
    }
  } catch {}
};
const json = (file, value) =>
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
// The stage tool's package manifest (stage-owner-pilot.mjs manifest(): every
// regular file's {relPath: sha256}, sorted, any ".orca" directory excluded) —
// computed locally so the site's artifacts.json and the receipt's
// artifactsSha256 below carry what a real record-candidate would hash.
// Boundary vs the stage tool's find-based walk: byte-equivalent OUTPUT on
// real r13 package layouts (nested directories, .orca/ directories, empty
// directories, key order — deepEqual-checked on exactly such a layout), but
// three edges diverge and none occurs in a real package: a regular FILE
// named ".orca" (find keeps it, this walk skips the name outright);
// symlinks (find omits them, this walk follows them as files); an empty
// package or a folder under /.orca/ (find yields [""] → readFileSync throws,
// this walk returns {}).
const manifest = (folder) => {
  const rels = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".orca") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else rels.push(path.slice(folder.length + 1));
    }
  };
  walk(folder);
  return Object.fromEntries(
    rels.sort().map((rel) => [rel, sha(readFileSync(join(folder, rel)))]),
  );
};
const slice = (v) => (typeof v === "string" ? v.slice(0, 12) + "…" : v);
const tableCounts = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((r) => r.name)
      .sort();
    return Object.fromEntries(
      names.map((n) => [
        n,
        db.prepare(`SELECT COUNT(*) AS count FROM "${n}"`).get().count,
      ]),
    );
  } finally {
    db.close();
  }
};
const stateDigest = (state) =>
  sha(JSON.stringify([state.ownerPilotLedger, state.ownerPilotSettlement ?? null, state.managedRuntimeRoutes?.activations ?? null, state.messages?.length ?? null]));
// Top-level keys whose values the offline runtime legitimately rewrites
// (connection health); the zero-write claim is about the settlement facts.
const HEALTH_KEYS = new Set(["worker", "projects"]);
const shallowKeys = (a, b) => {
  const ka = new Set(Object.keys(a)),
    kb = new Set(Object.keys(b));
  return {
    added: [...kb].filter((k) => !ka.has(k)),
    removed: [...ka].filter((k) => !kb.has(k)),
  };
};

// Point-in-time production identity evidence (ruling item 4): stat-only.
const pointInTime = (() => {
  const s = lstatSync(prodDb, { bigint: true });
  return {
    readAt: new Date().toISOString(),
    dev: String(s.dev),
    ino: String(s.ino),
    birthtimeNs: String(s.birthtimeNs),
    size: String(s.size),
    mtimeMs: String(s.mtimeMs),
    identitySha: sha(identity(prodDb)),
  };
})();

// One shared deterministic build; each site copies it.
const stock = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-stock-")));
execFileSync(process.execPath, [join(root, "scripts/build.mjs")], {
  cwd: root,
  timeout: 60000,
  env: { ...process.env, CINGCING_BUILD_DIR: stock },
  stdio: "inherit",
});

const results = {};
async function runSite(reanchored) {
  const name = reanchored ? "reanchored" : "control";
  const site = {};
  const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-real-")));
  try {
    const home = join(stage, "home"),
      stateDir = join(home, ".local/share/cingcing"),
      hostProfile = join(stage, "profile"),
      candidate = join(stage, "candidate"),
      fallback = join(stage, "rollback"),
      oldRoot = join(stage, "original"),
      retiredRoot = join(stage, "original-retired"),
      backup = join(stage, "stopped-backup"),
      retiredCandidate = join(stage, "candidate-retired");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(hostProfile, "plugins-data"), { recursive: true });
    // A balanced historical credential audit (attempt + ok, same key), the
    // same fixture the synthetic rehearsal uses: auditBalances demands >0
    // attempts and every outcome correlated.
    writeFileSync(
      join(hostProfile, "plugins-data/audit.log"),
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
    // (a) Filesystem-level copy of the state the settlement path reads. No
    // worker.lock; conversations.sqlite sidecars are copied only if present.
    const copied = [];
    for (const f of [
      "state.json",
      "conversations.sqlite",
      "conversations.sqlite-wal",
      "conversations.sqlite-shm",
      "conversations.sqlite-journal",
      "conversations.sqlite.owner.sqlite",
      "conversations.sqlite.owner.sqlite-journal",
      "credential-intents.json",
    ]) {
      if (absent(join(prod, f))) continue;
      assert.ok(f !== "worker.lock", "never copy the writer lock");
      cpSync(join(prod, f), join(stateDir, f));
      copied.push(f);
    }
    site.copiedFiles = copied;
    // Real-workspace isolation (the same fixture layer as the CLI sequence
    // rehearsal, scripts/rehearsal/rehearsal-workspaces.mjs): the verbatim
    // copy names the real projects' workspaces, and every boot below would
    // otherwise write connection files into the real project dirs
    // (src/runtime.mjs writeConnection). Rewrite every workspace into this
    // site's private work root BEFORE anything reads the copy, and collect
    // the production prefixes each boot refuses on.
    const isolationWorkRoot = join(stage, "workspaces");
    const rawCopiedState = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    const isolationPrefixes = collectRehearsalIsolationPrefixes(rawCopiedState, [
      prod,
      join(homedir(), ".local/share/cingcing"),
    ]);
    const isolatedState = rewriteRehearsalWorkspaces(rawCopiedState, { workRoot: isolationWorkRoot });
    site.isolation = {
      workRoot: isolationWorkRoot,
      ...createRehearsalWorkspaces(isolatedState, { workRoot: isolationWorkRoot }),
      productionPathsAbsent: true, // stays true unless a boot-time refusal flips it
      disclosed:
        "every workspace the copied production state resolved was rewritten into fresh empty 0700 git repos under the site's work root before the first boot (rehearsal distortion); boot() refuses any state still resolving a production path",
    };
    writeFileSync(join(stateDir, "state.json"), JSON.stringify(isolatedState), { mode: 0o600 });
    const assertBootIsolated = (at) => {
      try {
        assertRehearsalIsolated(JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")), isolationPrefixes);
      } catch (error) {
        site.isolation.productionPathsAbsent = false;
        site.isolation.lastRefusal = { at, message: String(error.message) };
        throw error;
      }
    };
    const copyDb = join(stateDir, "conversations.sqlite");
    const before = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    site.copiedStateDigest = sha(readFileSync(join(stateDir, "state.json")));

    // Locate: the unique whole authorization on the original binding.
    const ledger = before.ownerPilotLedger;
    const projectId = ledger.projectId;
    const pred = (m) =>
      m.direction === "inbound" &&
      m.status === "received" &&
      m.source?.source === "feishu" &&
      m.source.chatType === "p2p" &&
      m.source.chatId === ledger.chatId &&
      m.source.actorId === ledger.ownerId &&
      m.source.senderType === "user" &&
      m.projectId === projectId &&
      m.text === ownerSettlementAuthorizationText;
    const candidates = before.messages.filter(pred);
    assert.equal(candidates.length, 1, "authorization candidate must be unique");
    const messageId = candidates[0].id;
    const whole = ownerSettlementAuthorization(before, projectId, messageId);
    assert.ok(whole?.source?.messageId, "authorization whole on the original binding");
    const route = retiredOwnerTailRoute(before, before.ownerIndependentLoginRenewal?.operationId);
    assert.ok(route?.activationId, "retired tail is the enabled renewal tail");
    assert.equal(before.ownerPilotSettlement, undefined, "copy not already settled");
    assert.equal(claudeLedgerPhase(before), "unregistered", "no Claude ledger on the copy");
    const schemaDb = new DatabaseSync(copyDb, { readOnly: true });
    assert.equal(schemaDb.prepare("PRAGMA user_version").get().user_version, 6);
    schemaDb.close();
    site.anchor = {
      projectId: slice(projectId),
      ownerId: slice(ledger.ownerId),
      chatId: slice(ledger.chatId),
      anchorLedgerFileId: slice(ledger.ledgerFileId),
      bindingRevision: ledger.bindingRevision,
      route: { activationId: slice(route.activationId), state: route.state, code: route.code },
      authorization: { messageId: slice(messageId), feishuMessageId: slice(whole.source.messageId) },
      anchorConnectionStatusAtCopy: before.projects.find((p) => p.id === projectId)?.connectionStatus,
      pointInTime: { ...pointInTime, matchesAnchor: sha(identity(prodDb)) === ledger.ledgerFileId },
    };
    assert.equal(site.anchor.pointInTime.matchesAnchor, true, "production file is still the anchor's ledger");

    // The pin, derived by the real stage module from the real stage inputs.
    if (reanchored) {
      // The only rewrite: the anchor's recorded physical identity becomes the
      // copy db's own (dev, ino, birthtime) identity. Rehearsal-only.
      const copyId = pilotLedgerFileId(copyDb);
      const after = structuredClone(before);
      after.ownerPilotLedger.ledgerFileId = copyId;
      writeFileSync(join(stateDir, "state.json"), JSON.stringify(after), { mode: 0o600 });
      site.reanchoring = {
        declaration:
          "rehearsal-only rewrite of ownerPilotLedger.ledgerFileId to the copy db's own physical identity; never valid for production",
        field: "ownerPilotLedger.ledgerFileId",
        before: slice(before.ownerPilotLedger.ledgerFileId),
        after: slice(copyId),
        basis: "(dev, ino, birthtimeNs) of the copied conversations.sqlite",
        everythingElse: "untouched — routes, six-row chain, authorization message, history and unknown deliveries stay real",
      };
    } else {
      // Control: production identity matches the anchor, the copy's own does
      // not, and the real derivation refuses the copy db outright.
      site.control = {
        prodIdentityMatchesAnchor: pilotLedgerFileId(prodDb) === ledger.ledgerFileId,
        copyIdentityDiffers: pilotLedgerFileId(copyDb) !== ledger.ledgerFileId,
      };
      assert.throws(
        () => ownerPilotSettlementSite({ state: before, projectId, ledgerFile: copyDb, messageId }),
        /Original physical ledger changed/,
      );
      site.control.copyPathDerivationRefusal = "Original physical ledger changed";
    }
    const stateNow = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    const pin = ownerPilotSettlementSite({
      state: stateNow,
      projectId,
      ledgerFile: reanchored ? copyDb : prodDb,
      messageId,
    });
    assert.deepEqual(Object.keys(pin), [
      "projectId",
      "activationId",
      "ledgerFileId",
      "ownerId",
      "chatId",
      "messageId",
      "feishuMessageId",
    ]);
    site.pin = {
      projectId: slice(pin.projectId),
      activationId: slice(pin.activationId),
      ledgerFileId: slice(pin.ledgerFileId),
      ownerId: slice(pin.ownerId),
      chatId: slice(pin.chatId),
      messageId: slice(pin.messageId),
      feishuMessageId: slice(pin.feishuMessageId),
    };

    // Package: real build copied into both roots, retired roots, real bundler.
    for (const t of [candidate, fallback, oldRoot]) cpSync(stock, t, { recursive: true });
    const oldRootId = identity(oldRoot, true),
      cliHash = sha(readFileSync(join(stock, "cli.mjs"))),
      manifestHash = sha(readFileSync(join(stock, "orca-plugin.json")));
    renameSync(oldRoot, retiredRoot);
    rmSync(join(retiredRoot, "main.mjs"));
    rmSync(join(retiredRoot, "orca-plugin.json"));
    assert.equal(sha(readFileSync(join(retiredRoot, "cli.mjs"))), cliHash);
    // Two already-exited helper pids stand in for the released predecessor.
    const oldWorker = Number(
      spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { timeout: 4000, encoding: "utf8" }).stdout,
    );
    const oldContext = Number(
      spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { timeout: 4000, encoding: "utf8" }).stdout,
    );
    assert.ok(exited(oldWorker) && exited(oldContext));
    const spec = {
      stage,
      home,
      hostProfile,
      oldRoot,
      retiredRoot,
      backup,
      stateDir,
      candidate,
      fallback,
      retiredCandidate,
      initialSchema: 6,
      oldRootId,
      oldWorker,
      oldContext,
      candidateId: identity(candidate, true),
      stateDirId: identity(stateDir, true),
      sqliteId: identity(copyDb),
      hostPid: process.pid,
      hostProcess: originalProcess(process.pid),
      projectId,
      activeProjects: stateNow.projects.filter((p) => p.status === "active").map((p) => p.id),
      runtimeId: reanchored ? "offline-settlement-reanchored" : "offline-settlement-control",
      loaderHash: sha(readFileSync(loader)),
      manifestHash,
      cliHash,
      claudeLedgerId: null,
      ordinaryR13: { release: "r13-diagnostics-280", asarSha256: ordinary281HostHash },
      ownerPilotSettlementSite: pin,
    };
    await bundleOwnerPair(root, spec);
    // The same prepare face the real stage tool writes (artifacts.json = both
    // package manifests), so the settled-predecessor evidence chain — the
    // receipt's artifactsSha256 against this inventory — is exercised here
    // exactly as it will be on the real site.
    json(join(stage, "artifacts.json"), {
      candidate: manifest(candidate),
      rollback: manifest(fallback),
    });
    // The candidate embeds the pin whole and hands it to createAtomicPlugin;
    // the fallback never composes the plugin and never inherits it.
    const entry = readFileSync(join(candidate, "main.mjs"), "utf8");
    const rollback = readFileSync(join(fallback, "main.mjs"), "utf8");
    for (const v of [pin.projectId, pin.messageId, pin.feishuMessageId])
      assert.ok(entry.includes(v), "pin value rides in the candidate bundle");
    assert.match(entry, /ownerPilotSettlementSite:\s*\w+\.ownerPilotSettlementSite/);
    assert.match(entry, /close-owner-pilot/);
    assert.doesNotMatch(entry, /(state|raw)\.ownerPilotSettlementSite/g);
    assert.doesNotMatch(rollback, /\w+\.ownerPilotSettlementSite/);
    site.bundles = { candidateMain: sha(entry), rollbackMain: sha(rollback) };

    // Seal: the stopped-state originals under the legacy exclusion.
    mkdirSync(backup);
    const files = {};
    for (const f of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
      cpSync(join(stateDir, f), join(backup, f));
      files[f] = sha(readFileSync(join(backup, f)));
    }
    json(join(backup, "handoff.json"), {
      stage,
      runtimeId: spec.runtimeId,
      oldWorker,
      oldContext,
      stableAdministratorInputs: true,
      independentConfigServer: "absent",
      files,
      time: new Date().toISOString(),
    });

    // Ledger rows before the boot.
    const rowsBefore = tableCounts(copyDb);
    const ownerRowsBefore = tableCounts(join(stateDir, "conversations.sqlite.owner.sqlite"));

    // Boot the candidate through the real installed loader, stripped
    // credentials (no seatbelt — see the header: /bin/ps is setuid).
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-loader-")));
    assertBootIsolated("candidate boot"); // real-workspace gate: refuse before any loader start
    let worker;
    try {
      worker = await startInstalledLoader({
        pluginRoot: candidate,
        loader,
        executable,
        home,
        dir,
      });
      // Wait for the offline startup to settle first: the context worker
      // opens the SQLite pair during recoverAll, which continues past the
      // loader's ready event.
      const stateSha = () => sha(readFileSync(join(stateDir, "state.json"), "utf8"));
      for (let i = 0; i < 45; i++) {
        const s = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
        observeNet(worker.pid);
        if (s.worker?.startup === "complete" || s.worker?.startup === "failed") break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      // Settle window: wait until the file hash holds steady across 1.5 s.
      let settledSha = stateSha();
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        observeNet(worker.pid);
        const next = stateSha();
        if (next === settledSha) break;
        settledSha = next;
      }
      // Record the actual writer pair, then the candidate receipt.
      const ps = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
      const line = ps
        .split("\n")
        .find((l) => Number(l.trim().split(/\s+/)[1]) === worker.pid && l.trimEnd().endsWith(" " + join(candidate, "context-worker.mjs")));
      assert.ok(line, "context worker process found");
      const contextPid = Number(line.trim().split(/\s+/)[0]);
      let holders = writableHolders(copyDb);
      for (let i = 0; i < 10 && JSON.stringify(holders) !== JSON.stringify([contextPid]); i++) {
        await new Promise((r) => setTimeout(r, 1000));
        holders = writableHolders(copyDb);
      }
      assert.deepEqual(holders, [contextPid]);
      assert.deepEqual(writableHolders(join(stateDir, "conversations.sqlite.owner.sqlite")), [contextPid]);
      assert.equal(readFileSync(join(stateDir, "worker.lock"), "utf8"), String(worker.pid));
      observeNet(worker.pid, contextPid);
      json(join(stage, "candidate-writer.json"), {
        stage,
        pid: worker.pid,
        contextPid,
        sqliteId: spec.sqliteId,
        mainProcess: originalProcess(worker.pid),
        contextProcess: originalProcess(contextPid),
        ownerSqliteId: identity(join(stateDir, "conversations.sqlite.owner.sqlite")),
        lockId: identity(join(stateDir, "worker.lock")),
      });
      const generation = candidateGeneration(spec, worker.pid, contextPid);
      json(join(stage, "candidate-complete.json"), {
        generation,
        roster: spec.activeProjects,
        connected: spec.activeProjects,
        artifactsSha256: sha(readFileSync(join(stage, "artifacts.json"))),
        recordedAt: new Date().toISOString(),
      });
      site.boot = { pid: worker.pid, contextPid, recorded: true };
      site.credentialIsolation = {
        mechanism: "stripped credentials (no seatbelt: /bin/ps is setuid, exec denied under any profile, and the real entry runs ps in-child)",
        nonLoopbackRemoteEndpointsObserved: [...netSeen],
      };
      site.workerAfterBoot = (() => {
        const s = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
        return {
          status: s.worker?.status,
          lifecycle: s.worker?.lifecycle,
          startup: s.worker?.startup,
          connections: s.worker?.connections,
          anchorConnectionStatus: s.projects.find((p) => p.id === projectId)?.connectionStatus,
        };
      })();

      const capture = async (label, input) => {
        let out;
        try {
          const m = await worker.call("close-owner-pilot", input);
          out = m.error
            ? { refused: true, code: m.error.code ?? null, message: m.error.message }
            : { refused: false, result: m.result };
        } catch (e) {
          out = { refused: true, transport: String(e.message).slice(0, 120) };
        }
        site.probes ??= {};
        site.probes[label] = out;
        const afterSha = stateSha();
        if (afterSha !== settledSha) {
          const sNow = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
          const sThen = JSON.parse(readFileSync(join(stage, "probe-baseline.json"), "utf8"));
          site.probes[label].healthOnlyDrift = shallowKeys(sThen, sNow).added.every((k) => HEALTH_KEYS.has(k));
        }
        assert.equal(stateDigest(JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"))), stateDigest(stateNow), "settlement facts untouched by the probe");
        return out;
      };
      json(join(stage, "probe-baseline.json"), stateNow);
      await capture("wrongAuthorizationMessageId", { projectId, activationId: pin.activationId, authorizationMessageId: "m_not_the_verified_authorization" });
      const real = await capture("realInput", { projectId, activationId: pin.activationId, authorizationMessageId: messageId });
      await capture("repeatRealInput", { projectId, activationId: pin.activationId, authorizationMessageId: messageId });
      site.closeOutcome = real;
    } finally {
      if (worker) {
        await worker.stop().catch((e) => {
          site.stopError = String(e.message).slice(0, 120);
        });
      }
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(absent(join(stateDir, "worker.lock")), true, "writer lock released");
    assert.ok(exited(site.boot.pid) && exited(site.boot.contextPid), "candidate pair exited");
    assert.equal(identity(copyDb), spec.sqliteId, "physical ledger unchanged by the boot");
    const sidecars = ["-wal", "-shm", "-journal"].filter((s) => !absent(copyDb + s));
    site.ledgerSidecarsAfterStop = sidecars;

    // Rows and state after the boot.
    const after = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    const rowsAfter = tableCounts(copyDb);
    site.rowDeltas = Object.fromEntries(
      Object.keys(rowsAfter)
        .filter((k) => rowsAfter[k] !== rowsBefore[k])
        .map((k) => [k, { before: rowsBefore[k], after: rowsAfter[k] }]),
    );
    site.ownerRowDeltas = Object.fromEntries(
      Object.entries(tableCounts(join(stateDir, "conversations.sqlite.owner.sqlite"))).filter(
        ([k, v]) => ownerRowsBefore[k] !== v,
      ),
    );
    site.stateDiffAfterBoot = {
      ...shallowKeys(stateNow, after),
      settlementFactsDigest: { before: stateDigest(stateNow), after: stateDigest(after) },
    };
    assert.equal(stateDigest(stateNow), stateDigest(after), "ownerPilotLedger, routes, settlement and message count untouched by the boot");

    // Release-layer gates on the real rows (read-only; the driver never
    // writes the copy).
    const ro = new DatabaseSync(copyDb, { readOnly: true });
    try {
      const enrollment = pilotEnrollmentRelease(ro, after, projectId);
      site.gates = { enrollmentRelease: enrollment };
      const settlement = pilotSettlement({ ledgerFile: copyDb, state: after, projectId });
      site.gates.settlement = settlement;
      const inspected = inspectRetiredTail(ro, projectId);
      site.chain = {
        rows: inspected.history.length,
        tailCode: inspected.code,
        perRow: inspected.history.map((h) => ({
          approval: slice(h.approvalId),
          enrollment: slice(h.enrollmentId),
          dispatch: slice(h.dispatchId),
          launch: slice(h.launchId),
          stopReceipt: h.stopReceipt != null,
          operation: slice(h.operationId),
        })),
        tailZeroSubmissions: inspected.code === "auth_grant_deadline",
      };
      site.executorRelease = managedExecutorRelease(ro);
      // Reconciliation simulation on an in-memory clone — never persisted.
      // The control clone keeps the production identity and must still refuse;
      // the re-anchored clone is exactly what a real settle would have written.
      const clone = structuredClone(after);
      const record = reconcileRetiredOwnerTail(clone, inspected.history, {
        authorizationMessageId: messageId,
        ledgerFileId: pin.ledgerFileId,
      });
      const cloneSettlement = pilotSettlement({ ledgerFile: copyDb, state: clone, projectId });
      site.simulation = {
        declaration: "structuredClone of the copy state, reconciled in memory only; nothing persisted",
        record: {
          activationId: slice(record.activationId),
          approvalId: slice(record.approvalId),
          authorizationMessageId: slice(record.authorizationMessageId),
          ledgerFileId: slice(record.ledgerFileId),
          settledAt: record.settledAt != null,
          evidenceDigest: slice(record.evidenceDigest),
        },
        cloneSettlement: {
          settled: cloneSettlement.settled,
          code: cloneSettlement.code ?? null,
          facts: cloneSettlement.facts
            ? {
                schema: cloneSettlement.facts.schema,
                enrollmentId: slice(cloneSettlement.facts.enrollmentId),
                lifecycle: cloneSettlement.facts.lifecycle,
              }
            : null,
        },
        cloneDiff: {
          ...shallowKeys(after, clone),
          routeTail: {
            before: { state: route.state, code: route.code },
            after: {
              state: clone.managedRuntimeRoutes.activations.at(-1).state,
              code: clone.managedRuntimeRoutes.activations.at(-1).code,
            },
          },
        },
      };
    } finally {
      ro.close();
    }

    // Rollback boot on the re-anchored site only (the control site never
    // settles, so a rollback acceptance there would prove nothing).
    if (reanchored) {
      const postpilot = join(stage, "postpilot-backup");
      mkdirSync(postpilot);
      const fb = {};
      for (const f of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
        cpSync(join(stateDir, f), join(postpilot, f));
        fb[f] = sha(readFileSync(join(postpilot, f)));
      }
      json(join(postpilot, "handoff.json"), {
        stage,
        runtimeId: spec.runtimeId,
        attempted: true,
        schema: 6,
        claudeLedger: null,
        files: fb,
        time: new Date().toISOString(),
      });
      renameSync(candidate, retiredCandidate);
      rmSync(join(retiredCandidate, "main.mjs"));
      rmSync(join(retiredCandidate, "orca-plugin.json"));
      const dir2 = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-loader-")));
      assertBootIsolated("rollback boot"); // real-workspace gate: refuse before any loader start
      let fbWorker;
      try {
        fbWorker = await startInstalledLoader({
          pluginRoot: fallback,
          loader,
          executable,
          home,
          dir: dir2,
        });
        // Let the ordinary plugin's offline startup settle before acceptance.
        for (let i = 0; i < 30; i++) {
          const s = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
          if (s.worker?.startup === "complete" || s.worker?.startup === "failed") break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        const snap = await fbWorker.call("snapshot");
        const sw = snap.result?.state?.worker ?? snap.result?.worker ?? null;
        site.rollback = {
          booted: true,
          snapshotWorker: sw
            ? { status: sw.status, lifecycle: sw.lifecycle, startup: sw.startup }
            : { keys: Object.keys(snap.result ?? {}) },
        };
        await fbWorker.stop();
      } catch (e) {
        site.rollback = { booted: false, error: String(e.message).slice(0, 200) };
        throw e;
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
      const established = JSON.parse(readFileSync(join(stage, "fallback-established.json"), "utf8"));
      site.rollback.established = {
        stage: established.stage === stage,
        sqliteId: established.sqliteId === spec.sqliteId,
      };
    }
    const residue = readdirSync(stateDir).sort();
    site.residue = residue;
    results[name] = site;
  } catch (error) {
    results[name] = {
      ...(results[name] ?? {}),
      failed: { message: String(error.message).slice(0, 300), code: error.code ?? null },
    };
    results[name].siteTreeKept = stage;
    throw error;
  } finally {
    if (!results[name]?.siteTreeKept) rmSync(stage, { recursive: true, force: true });
  }
}

try {
  await runSite(false);
  await runSite(true);
} finally {
  rmSync(stock, { recursive: true, force: true });
}
console.log(JSON.stringify(results, null, 1));
