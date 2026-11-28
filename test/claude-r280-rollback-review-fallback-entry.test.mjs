// Layer B of the independent rollback review (test/claude-r280-rollback-review
// .test.mjs is layer A, in process): the formal paired fallback entry
// (scripts/release/owner-pilot-fallback.mjs) as a process, bundled with
// bundleOwnerPair's exact options and the site baked in, started over the exact
// code path the installed loader takes — activate(host) -> legacy(host) ->
// activatePlugin(host) with no options at all — on a site that carries Core's
// Claude records: a fixed claudeLedger, the owner pilot's anchor and a
// handover in effect (the shape production has). The harness is
// test/claude-paired-fallback-entry.test.mjs's (e534929), with the records
// seeded; its four tests run unchanged beside this file. The one difference in
// the copied driver fixture: its receipt ids are unique per worker process —
// the product compares a new receipt with every delivery of the endpoint, so
// a fallback reusing the candidate era's "om_out_1" is a real conflict.
//
// Stood in, and why: the test process is not the Orca host, so owner-pilot-
// site.mjs's assertHost and its loader path are replaced; the Feishu SDK and
// the Orca CLI are fixtures. Every other guard of the entry is the real one.
// The real Claude Code 2.1.81 CLI answers the isolated loopback model, the real
// context worker opens Core's ledger. Nothing reaches a host, Feishu, a model
// or a production site.
//
// Gates, as the coordinator named them (this file marks them, it does not
// judge them):
//   G1 "the application is not stopped within its scope": the fallback entry
//      passes {claudeSelectionFile:false}, the default export drops it, and a
//      residual claude-routing.json re-composes a live route;
//   G2 "a bad ledger fails the whole site / is silently initialised": a ledger
//      that cannot be opened fails the plugin's activation; one emptied in
//      place is adopted as a new ledger.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { createProject, Store } from "../src/core.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";
import { ownerPilotApprovalId, ownerPilotChannelId } from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { claudeLedgerPathIdentity } from "../src/managed-claude-ledger.mjs";
import { ledgerSnapshot } from "./fixtures/sqlite-ledger-dump.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const driver = join(root, "test", "fixtures", "fallback-entry-driver.mjs");
const pair = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: "import { createRequire as _require } from 'node:module';import {fileURLToPath as _path} from 'node:url';import {dirname as _dir} from 'node:path';const require=_require(import.meta.url),__filename=_path(import.meta.url),__dirname=_dir(__filename);",
  },
};
const sidecar = {
  ...pair,
  target: "node24",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
};
const standIns = () => ({
  name: "fixture-site-and-sdk",
  setup(b) {
    b.onResolve({ filter: /^\.\/owner-pilot-site\.mjs$/ }, () => ({ path: "site", namespace: "fixture" }));
    b.onResolve({ filter: /^@larksuiteoapi\/node-sdk$/ }, () => ({ path: "sdk", namespace: "fixture" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
      contents:
        path === "site"
          ? `export * from ${JSON.stringify(join(root, "scripts", "release", "owner-pilot-site.mjs"))};
export const loader = process.argv[1];
export function assertHost() {}
`
          : `export * from ${JSON.stringify(join(root, "test", "fixtures", "lark-sdk-stand-in.mjs"))};\n`,
      resolveDir: root,
    }));
  },
});
const claudeExecutable = await (async () => {
  for (const candidatePath of [process.env.CLAUDE_CODE_EXECUTABLE, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"].filter(Boolean)) {
    try {
      const binary = await realpathSync(candidatePath);
      const { stdout } = await promisify(execFile)(binary, ["--version"], { env: { PATH: process.env.PATH }, timeout: 20000 });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const options = {
  timeout: 240000,
  skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
};

const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const other = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };
const profile = (executable, endpoint) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
  endpoint,
});
const privateEventFor = (messageId, text, { chat = "oc_dm", actor = "FAKE-OWNER", eventId = "evt_" + messageId } = {}) => ({
  event_id: eventId,
  sender: { sender_type: "user", sender_id: { open_id: actor } },
  message: {
    message_id: messageId,
    chat_id: chat,
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
    create_time: String(Date.now()),
  },
});
const otherEvent = (messageId, text = "ordinary private request " + messageId) =>
  privateEventFor(messageId, text, { chat: "oc_other", actor: other.ownerId });

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const lines = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const replacer = (k, v) => (typeof v === "bigint" ? v.toString() : v);
// The physical identity of the regular file at a path, in the ledger dump's
// form (device/inode/birth), or null when nothing is there.
const physical = (path) => {
  let stat;
  try {
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function changedTables(before, after) {
  const out = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = JSON.stringify(before.tables[name] ?? [], replacer), b = JSON.stringify(after.tables[name] ?? [], replacer);
    if (a !== b) {
      const rows = (d) => (d.tables[name] ?? []).map((r) => JSON.stringify(r, replacer));
      const [ra, rb] = [rows(before), rows(after)];
      out[name] = { before: ra.length, after: rb.length, added: rb.filter((r) => !ra.includes(r)).length, removed: ra.filter((r) => !rb.includes(r)).length };
    }
  }
  return out;
}
function changedPages(before, after) {
  const pages = [];
  for (let p = 0; (p + 1) * 4096 <= Math.max(before.length, after.length); p++)
    if (!before.subarray(p * 4096, (p + 1) * 4096).equals(after.subarray(p * 4096, (p + 1) * 4096))) pages.push(p + 1);
  return pages;
}
// What Core's record names, as plain JSON, read-only.
const CARRIED_KEYS = ["claudeLedger", "ownerPilotClaudeHandover", "ownerPilotLedger", "managedRuntimeRoutes"];
const carried = (state) => Object.fromEntries(CARRIED_KEYS.map((k) => [k, state[k]]));

// The anchor project's pilot, formally closed, and the trusted decision in
// effect, as the in-process review seeds them.
async function seedHandover(stateFile, workspacePath) {
  const pilotAnchor = {
    approvalId: ownerPilotApprovalId,
    projectId: target.projectId,
    chatId: "oc_dm",
    appId: target.appId,
    ownerId: target.ownerId,
    bindingRevision: 0,
    ledgerFileId: "a".repeat(64),
  };
  const activation = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    approvalRevision: 1,
    scope: { projectId: target.projectId, channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: target.ownerId,
    endpoint: { endpointId: target.appId, appId: target.appId, brand: "feishu", ownerId: target.ownerId },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspacePath,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "enr_1",
    sources: [{
      sourceKey: "om_decision_1",
      eventId: "evt_1",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dsp_1",
    }],
  };
  const handoff = {
    version: 1,
    anchorDigest: handoverDigest(pilotAnchor),
    activationsDigest: handoverDigest([activation]),
  };
  const decidedAt = Date.now();
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  writeFileSync(
    stateFile,
    JSON.stringify({
      ...state,
      ownerPilotLedger: pilotAnchor,
      managedRuntimeRoutes: { version: 1, activations: [activation] },
      ownerPilotClaudeHandover: {
        version: 1,
        projectId: target.projectId,
        handovers: [{ decidedAt, notBefore: decidedAt, anchorDigest: handoff.anchorDigest, activationsDigest: handoff.activationsDigest }],
      },
    }),
    { mode: 0o600 },
  );
  return handoff;
}

const cleanups = [];
let site;
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// One stopped site for the whole file, carrying Core's Claude records: the
// candidate generation (a separate process over the product entry) composed the
// route for the anchor project through its handoff and for the other project
// through a plain binding, answered om_s1 (sent), failed to learn the outcome
// of om_u1's reply (uncertain), and exited. The pair is then bundled with the
// site baked in, as the publisher does.
async function harness() {
  if (site) return site;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "claude-r280-review-fallback-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"),
    stage = join(base, "stage"),
    stateDir = join(home, ".local", "share", "cingcing"),
    claudeLedger = join(stateDir, "managed-claude.sqlite"),
    core = join(stateDir, "conversations.sqlite"),
    candidate = join(stage, "candidate"),
    retiredCandidate = join(stage, "candidate-retired"),
    fallback = join(stage, "rollback"),
    oldRoot = join(stage, "original"),
    retiredRoot = join(stage, "original-retired"),
    hostProfile = join(stage, "profile"),
    hostBin = join(stage, "host", "bin"),
    backup = join(stage, "postpilot-backup");
  for (const dir of [stateDir, candidate, fallback, oldRoot, join(hostProfile, "plugins-data"), hostBin, backup])
    mkdirSync(dir, { recursive: true });
  const projects = [
    { id: "p", name: "Target", workspace: join(base, "workspace-p"), worktreeId: "wp", terminalHandle: "tp", appId: target.appId, ownerId: target.ownerId },
    { id: "q", name: "Other", workspace: join(base, "workspace-q"), worktreeId: "wq", terminalHandle: "tq", appId: other.appId, ownerId: other.ownerId },
  ];
  const stateFile = join(stateDir, "state.json");
  const store = new Store(stateFile);
  await store.load();
  await store.transact((s) => {
    for (const p of projects) {
      mkdirSync(p.workspace);
      const { workspace, ...rest } = p;
      s.projects.push(createProject({ ...rest, workspacePath: workspace, bootstrapStatus: "delivered", introductionEstablished: true }));
    }
  });
  const handoff = await seedHandover(stateFile, await realpathSync(projects[0].workspace));
  writeFileSync(join(stage, "host-secrets.json"), JSON.stringify(Object.fromEntries(projects.flatMap((p) => [["app:" + p.id, "FAKE-APP-SECRET-" + p.id], ["token:" + p.id, "c".repeat(64)]]))));
  const cli = join(hostBin, "orca");
  writeFileSync(join(stage, "host", "terminals.json"), JSON.stringify(Object.fromEntries(projects.map((p) => [p.worktreeId, { handle: p.terminalHandle, worktreeId: p.worktreeId, agentIdentity: "codex", connected: true, writable: true, executionHostId: "local", worktreePath: p.workspace }]))));
  writeFileSync(cli, `#!${process.execPath}
import { appendFileSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const stage = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
appendFileSync(join(stage, "cli-calls.jsonl"), JSON.stringify(args) + "\\n");
const out = (envelope, code) => { writeSync(1, JSON.stringify(envelope) + "\\n"); process.exit(code); };
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const terminals = JSON.parse(readFileSync(join(stage, "host", "terminals.json"), "utf8"));
if (args[0] === "worktree" && args[1] === "list") out({ ok: true, result: { worktrees: [] } }, 0);
else if (args[0] === "terminal" && args[1] === "list") {
  const worktree = String(flag("--worktree")).replace(/^id:/, "");
  out({ ok: true, result: { terminals: terminals[worktree] ? [terminals[worktree]] : [] } }, 0);
} else if (args[0] === "terminal" && args[1] === "read") out({ ok: true, result: { terminal: { tail: [] } } }, 0);
else if (args[0] === "terminal" && args[1] === "send") {
  appendFileSync(join(stage, "applied.jsonl"), JSON.stringify({ handle: flag("--terminal"), text: flag("--text") }) + "\\n");
  out({ ok: true, result: { send: { accepted: true, stages: ["input_accepted"] } } }, 0);
} else out({ ok: false, error: { code: "FIXTURE_UNSUPPORTED" } }, 1);
`, { mode: 0o755 });
  chmodSync(cli, 0o755);
  const model = await localModel((body) => {
    const wire = JSON.stringify(body.messages);
    return { type: "text", text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
  });
  cleanups.push(() => model.close());
  const env = (homeDir) => ({
    HOME: homeDir,
    PATH: [hostBin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    ORCA_CLI_COMMAND: cli,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: "en_US.UTF-8",
  });
  const children = new Set();
  cleanups.push(() => {
    for (const child of children) child.kill();
  });
  function launch(entry, role, { homeDir = home } = {}) {
    const child = fork(driver, [entry, role, stage], { env: env(homeDir), stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.add(child);
    const log = [];
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => log.push(String(chunk)));
    const waiting = [], inbox = [], received = [];
    child.on("message", (message) => {
      received.push(message);
      const index = waiting.findIndex((w) => w.match(message));
      if (index === -1) inbox.push(message);
      else waiting.splice(index, 1)[0].resolve(message);
    });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => { children.delete(child); resolve({ code, signal }); }));
    const wait = (match, label, timeout = 90000) => {
      const index = inbox.findIndex(match);
      if (index !== -1) return Promise.resolve(inbox.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        w.timer = setTimeout(() => {
          const i = waiting.indexOf(w);
          if (i !== -1) {
            waiting.splice(i, 1);
            reject(new Error("timeout waiting for " + label + "\n" + log.join("")));
          }
        }, timeout);
        waiting.push(w);
      });
    };
    let seq = 0;
    const request = async (type, fields = {}, label = type) => {
      const id = ++seq;
      child.send({ id, type, ...fields });
      const reply = await wait((m) => m.id === id, label);
      if (reply.type === "error") throw new Error(reply.error + "\n" + log.join(""));
      return reply;
    };
    return { child, request, wait, exited, log, received };
  }
  const applied = () => lines(join(stage, "applied.jsonl"));
  const outbound = () => lines(join(stage, "outbound.jsonl"));
  const cliCalls = () => lines(join(stage, "cli-calls.jsonl"));
  const outboundText = () => outbound().map((o) => JSON.parse(o.data.content).text ?? null);
  const appliedText = (handle) => applied().filter((a) => a.handle === handle).map((a) => /"text":"([^"]*)"/.exec(a.text)?.[1] ?? a.text.slice(0, 40));
  const ledger = (path) => (existsSync(path) ? ledgerSnapshot(path) : null);
  const state = async () => {
    const s = JSON.parse(readFileSync(stateFile, "utf8"));
    return {
      projects: s.projects.map((p) => [p.id, p.status, p.connectionStatus, p.ownerId, p.appId, p.terminalHandle]),
      messages: (s.messages ?? []).map((m) => [m.direction, m.source?.messageId, m.status]),
      deliveries: (s.deliveries ?? []).map((d) => [d.projectId, d.status, d.source?.messageId]),
      events: (s.events ?? []).map((e) => e.source?.messageId),
      carried: carried(s),
    };
  };
  const claudeSelection = (proj) => ({ projects: [proj], profile: profile(claudeExecutable, model.endpoint) });
  const handoverBinding = { ...target, handoff };

  // A: the candidate generation, with the records in Core.
  const c = launch(join(root, "src", "main.mjs"), "candidate");
  await c.request("activate", { options: { claudeRouting: claudeSelection(handoverBinding) } }, "candidate activated");
  await c.wait((m) => m.type === "connected" && m.appId === target.appId, "target connection");
  await c.wait((m) => m.type === "connected" && m.appId === other.appId, "other connection");
  const context = await c.request("context", { projectIds: ["p", "q"] });
  assert.equal(context.status, "ready");
  assert.equal((await c.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.") })).status, "received");
  await eventually(() => outboundText().includes("stored WORD-s1"), "the sent receipt", 90000);
  await c.request("fail-next-sends", { n: 3 });
  assert.equal((await c.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.") })).status, "received");
  await eventually(async () => (await ledger(claudeLedger))?.tables.managed_deliveries?.some((d) => d.state === "uncertain"), "the uncertain delivery", 90000);
  assert.equal((await c.request("emit", { appId: other.appId, event: otherEvent("om_q1") })).status, "received");
  await eventually(() => applied().length === 1, "the other project's ordinary send", 30000);
  await c.request("deactivate", {}, "candidate stopped");
  await c.exited;
  await eventually(async () => {
    const launches = (await ledger(claudeLedger))?.tables.managed_launches ?? [];
    return launches.length > 0 && launches.every((l) => l.state === "stopped");
  }, "the candidate's launches stopped by its own close");
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
  const left = await state();
  assert.equal(left.carried.claudeLedger?.fileId, claudeLedgerPathIdentity(claudeLedger), "Core fixed the ledger it created");
  writeFileSync(join(stateDir, "credential-intents.json"), JSON.stringify({ version: 1, keys: {} }));
  const spec = {
    stage, home, hostPid: process.pid, runtimeId: "fixture-claude-r280-review-fallback", initialSchema: 6,
    stateDir, stateDirId: identity(stateDir, true), sqliteId: identity(core),
    candidate, candidateId: identity(candidate, true), retiredCandidate, fallback,
    oldRoot, oldRootId: identity(oldRoot, true), retiredRoot,
    oldWorker: context.pid, oldContext: context.contextPid, hostProfile,
    cliHash: sha(readFileSync(join(root, "src", "cli.mjs"))),
  };
  const define = { __CINGCING_OWNER_SITE__: JSON.stringify(spec) };
  await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-entry.mjs"], outfile: join(candidate, "main.mjs"), define, plugins: [standIns()] });
  await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-fallback.mjs"], outfile: join(fallback, "main.mjs"), define, plugins: [standIns()] });
  for (const entryPoint of ["src/managed-claude-routing.mjs", "src/context-worker.mjs"])
    await build({ ...sidecar, entryPoints: [entryPoint], outfile: join(fallback, entryPoint.split("/").pop()) });
  copyFileSync(join(root, "src", "cli.mjs"), join(fallback, "cli.mjs"));
  copyFileSync(join(root, "src", "cli.mjs"), join(oldRoot, "cli.mjs"));
  renameSync(oldRoot, retiredRoot);
  renameSync(candidate, retiredCandidate);
  writeFileSync(join(hostProfile, "plugins-data", "audit.log"), ["attempt", "ok"].map((outcome) => JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "fixture", outcome })).join("\n") + "\n");
  writeFileSync(join(stage, "candidate-attempt.json"), JSON.stringify({ pid: context.pid, hostPid: process.pid }));
  writeFileSync(join(stage, "candidate-writer.json"), JSON.stringify({ stage, sqliteId: spec.sqliteId, pid: context.pid, contextPid: context.contextPid }));
  const files = {};
  for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
    copyFileSync(join(stateDir, name), join(backup, name));
    files[name] = sha(readFileSync(join(backup, name)));
  }
  writeFileSync(join(backup, "handoff.json"), JSON.stringify({ stage, runtimeId: spec.runtimeId, files, attempted: true, schema: 6 }));
  site = Object.freeze({
    base, stage, home, stateDir, stateFile, claudeLedger, core, fallback, model, spec, applied, appliedText, outbound, outboundText, cliCalls, state, ledger,
    claudeBefore: await ledger(claudeLedger),
    claudeBytes: readFileSync(claudeLedger),
    carriedBefore: left.carried,
    start: (options) => launch(join(fallback, "main.mjs"), "fallback", options),
    handoverBinding,
    claudeSelection,
    profile,
  });
  return site;
}

// Starts the fallback entry, waits for both connections, returns the process.
async function open(h, t) {
  const f = h.start();
  janitor(t).live.push(f);
  const outcome = await f.request("activate", {}, "fallback activated");
  t.diagnostic(`fallback activation: ${outcome.type} ${outcome.error ?? ""}`);
  if (outcome.type === "activated")
    for (const appId of [target.appId, other.appId]) await f.wait((m) => m.type === "connected" && m.appId === appId, appId + " connection");
  return { f, outcome };
}
async function stop(f) {
  await f.request("deactivate", {}, "fallback stopped");
  await f.exited;
}
// Per-test undo: what a test leaves running, locked or renamed is put back
// when the test ends, pass or fail. The site is one for the whole file, so one
// failure must not refuse every later open ("Legacy writer still owns the
// state") or hide its ledger.
const janitors = new WeakMap();
function janitor(t) {
  let j = janitors.get(t);
  if (j) return j;
  j = { live: [], undo: [] };
  janitors.set(t, j);
  t.after(async () => {
    for (const f of j.live) {
      if (f.child.exitCode === null && f.child.signalCode === null) {
        f.child.kill("SIGKILL");
        await f.exited;
      }
      // A lock a killed or refused process left behind names that dead pid.
      const lock = join(site.stateDir, "worker.lock");
      if (existsSync(lock) && readFileSync(lock, "utf8") === String(f.child.pid)) rmSync(lock);
    }
    for (const fn of j.undo.reverse()) {
      try {
        await fn();
      } catch (error) {
        t.diagnostic(`cleanup: ${error.message}`);
      }
    }
  });
  return j;
}
// The site as the harness left it: the original ledger at its path (a kept
// original comes back over whatever stands there), no selection file, no copy.
const siteRestore = (h, j) =>
  j.undo.push(() => {
    rmSync(join(h.stateDir, "claude-routing.json"), { force: true });
    const kept = h.claudeLedger + ".kept";
    if (existsSync(kept)) {
      rmSync(h.claudeLedger, { force: true });
      renameSync(kept, h.claudeLedger);
    }
    rmSync(h.claudeLedger + ".copy", { force: true });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A terminal send since a mark whose NEW message carries the text. The owner
// prompt quotes the chat's earlier history first ({"direction":…,"text":…}),
// then the new message as its own JSON object ({"text":…,"chatId":…}): the
// object's opening is matched, so only the new message counts.
const served = (h, mark, handle, text) =>
  h.applied().slice(mark).some((a) => a.handle === handle && a.text.includes(JSON.stringify({ text }).slice(0, -1)));
// What a stalled run looks like from outside, for a failure message.
async function dump(h, f, before = {}) {
  const s = await h.state();
  return [
    "applied: " + JSON.stringify(h.applied().slice(before.applied ?? 0).map((a) => [a.handle, textOf(a)])),
    "cli calls: " + JSON.stringify(h.cliCalls().slice(-16).map((c) => c.slice(0, 9))),
    "outbound: " + JSON.stringify(h.outboundText().slice(before.outbound ?? 0)),
    "Core messages: " + JSON.stringify(s.messages.slice(-8)),
    "Core deliveries: " + JSON.stringify(s.deliveries.slice(-8)),
    "projects: " + JSON.stringify(s.projects),
    "log: " + (f?.log.join("") ?? "").split("\n").filter((l) => /Cingcing|rror/.test(l)).slice(-24).join("\n"),
  ].join("\n");
}
// The settled state after a fallback run stopped: what the run changed.
async function settled(h, before) {
  const after = await h.ledger(h.claudeLedger);
  return {
    sameFile: after?.identity === h.claudeBefore.identity,
    pages: changedPages(h.claudeBytes, readFileSync(h.claudeLedger)),
    tables: changedTables(h.claudeBefore, after),
    carried: JSON.stringify((await h.state()).carried) === JSON.stringify(h.carriedBefore),
    applied: h.appliedText,
    outbound: h.outboundText,
    requests: h.model.requests.length,
  };
}

// G1/G2 boundary, first: the fallback as the publisher ships it, on the
// production shape (a residual claude-routing.json naming the anchor project
// through its handoff) — the switch the entry passes is dropped, and the
// route is composed again. The old sources stay refused; a new source turns
// on Claude. Measured, with the gate named.
test(
  "B, the packaged fallback entry on a records-bearing site with the residual selection file (G1): the old sent and uncertain sources are not served again; a new anchor-chat source turns on Claude — the route is composed, not suspended",
  options,
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    writeFileSync(join(h.stateDir, "claude-routing.json"), JSON.stringify(h.claudeSelection(h.handoverBinding)), { mode: 0o600 });
    const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
    const { f, outcome } = await open(h, t);
    assert.equal(outcome.type, "activated", outcome.error);
    assert.equal(readFileSync(join(h.stateDir, "worker.lock"), "utf8"), String(f.child.pid));
    // The first redelivery of each old source, by the original event id, and
    // om_s1 once more by a fresh one (the protection is by message id).
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.") });
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.") });
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: "evt_fresh_s1" }) });
    await sleep(3000);
    assert.equal(h.applied().slice(before.applied).some((a) => a.handle === "tp"), false, "an old source took the ordinary path");
    assert.equal(h.model.requests.length, before.requests, "an old source ran a Claude turn");
    // A new anchor-chat source: G1.
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_n1", "Remember WORD-n1. Reply OK.") });
    await eventually(() => h.outbound().length === before.outbound + 1, "a Claude reply for the rolled-back target", 90000);
    assert.equal(h.outboundText().at(-1), "stored WORD-n1");
    assert.equal(h.model.requests.length, before.requests + 1);
    const repliedAt = Date.now();
    await eventually(async () => (await h.ledger(h.claudeLedger))?.tables.managed_deliveries.filter((d) => d.state === "sent").length === 2, "the reply recorded as sent", 60000);
    t.diagnostic(`G1: the new source's reply was recorded sent ${Date.now() - repliedAt}ms after the send was seen`);
    // The other project stays ordinary.
    await f.request("emit", { appId: other.appId, event: otherEvent("om_q2") });
    const qServed = await eventually(() => served(h, before.applied, "tq", "ordinary private request om_q2"), "the other project's ordinary send", 30000).then(() => true, () => false);
    if (!qServed) throw new Error("the other project's ordinary send did not happen\n" + (await dump(h, f, before)));
    await stop(f);
    assert.equal(existsSync(join(h.stateDir, "worker.lock")), false);
    const after = await h.ledger(h.claudeLedger);
    assert.equal(after.identity, h.claudeBefore.identity, "the Claude ledger is the same file");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "sent", "uncertain"]);
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id), ["om_s1", "om_u1", "om_n1"], "the only new claim is the new source");
    assert.equal(settledState(after, h), true);
    assert.deepEqual((await h.state()).carried, h.carriedBefore);
    assert.deepEqual(h.applied().slice(before.applied).filter((a) => a.handle === "tp"), [], "the anchor project's sources never took the ordinary path");
    t.diagnostic(
      `G1 on the packaged fallback: the residual selection file re-composed the route — a new anchor-chat source ran a Claude turn (${before.requests} -> ${h.model.requests.length} model requests); old sources not served; receipts ${JSON.stringify(after.tables.managed_deliveries.map((d) => [d.outbox_id, d.state]))}`,
    );
    rmSync(join(h.stateDir, "claude-routing.json"));
  },
);
function settledState(after, h) {
  // Rows of the candidate's era are kept: nothing removed from any table.
  return Object.values(changedTables(h.claudeBefore, after)).every((d) => d.removed === 0);
}

// The fallback with no residual selection file: the handover's record alone
// fences the anchor chat. Green, as the release notes describe it.
test(
  "B, the packaged fallback entry on a records-bearing site without a selection file: the old sent and uncertain sources are not served again at their first redelivery, the anchor chat is fenced with one owner notice, another chat of the anchor project and the other project serve ordinarily, every ledger row and Core record is kept",
  options,
  async (t) => {
    const h = await harness();
    // What this run changes is measured against the site as this test opens it.
    const start = await h.ledger(h.claudeLedger), startBytes = readFileSync(h.claudeLedger);
    const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
    const { f, outcome } = await open(h, t);
    assert.equal(outcome.type, "activated", outcome.error);
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.") });
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.") });
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: "evt_again_s1" }) });
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_n2", "Remember WORD-n2. Reply OK.") });
    await sleep(3000);
    // Another private chat of the anchor project: ordinary (the fence is the
    // anchor chat alone while the residual ledger is readable).
    await f.request("emit", { appId: target.appId, event: privateEventFor("om_n3", "another chat of the anchor project", { chat: "oc_other" }) });
    await eventually(() => served(h, before.applied, "tp", "another chat of the anchor project"), "the anchor project's other chat stays ordinary", 30000);
    await f.request("emit", { appId: other.appId, event: otherEvent("om_q3") });
    await eventually(() => served(h, before.applied, "tq", "ordinary private request om_q3"), "the other project's ordinary send", 30000);
    await stop(f);
    const notices = h.outboundText().slice(before.outbound);
    t.diagnostic(`notices: ${JSON.stringify(notices)}`);
    assert.deepEqual(h.applied().slice(before.applied).filter((a) => a.handle === "tp").map((a) => /another chat of the anchor project/.test(a.text)), [true]);
    assert.deepEqual(h.outboundText().slice(before.outbound), ["Claude 私聊路由已暂停（claude_handover_without_route）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。"]);
    assert.equal(h.model.requests.length, before.requests, "no Claude turn without the route");
    const after = await h.ledger(h.claudeLedger);
    assert.equal(after.identity, h.claudeBefore.identity, "the Claude ledger is the same file");
    const pages = changedPages(startBytes, readFileSync(h.claudeLedger));
    t.diagnostic(`Claude ledger pages changed: ${JSON.stringify(pages)}; tables: ${JSON.stringify(changedTables(start, after))}`);
    assert.ok(pages.every((page) => page === 1), "a page other than the header page differs: " + JSON.stringify(pages));
    assert.deepEqual(changedTables(start, after), {}, "every Claude ledger row is preserved");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state), start.tables.managed_deliveries.map((d) => d.state), "no delivery changed");
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id), start.tables.claude_dm_sources.map((c) => c.message_id), "no new claim");
    assert.deepEqual((await h.state()).carried, h.carriedBefore, "Core's Claude records are carried untouched");
    const s = await h.state();
    assert.deepEqual(s.deliveries.filter((d) => ["om_s1", "om_u1", "om_n2"].includes(d[2])).map((d) => d[2]), [], "fenced sources have no Core delivery");
    assert.deepEqual(s.events.filter((e) => ["om_s1", "om_u1", "om_n2"].includes(e)), [], "fenced sources are not Core events");
    t.diagnostic(`diagnostics: ${JSON.stringify(f.log.join("").split("\n").filter((l) => /Cingcing/.test(l)))}`);
  },
);

// Probes of one fallback run, shared by (a) and G2. The old sent and uncertain
// sources come first by their original event ids; then a fresh anchor-chat
// source, a fresh source in another chat of the anchor project, and a fresh
// source of the other project — waited for, since it proves the ingress is
// live — then a grace period in which any late Claude launch would show.
let serial = 100;
const fresh = (prefix) => prefix + ++serial;
const textOf = (a) => /"text":"([^"]*)"/.exec(a.text)?.[1] ?? a.text.slice(0, 40);
const NOTICE = /Claude 私聊路由已暂停（([a-z_]+)）：/;
async function exited(f, ms = 20000) {
  const result = await Promise.race([f.exited, sleep(ms).then(() => null)]);
  if (result !== null) return "exited " + (result.code ?? result.signal);
  f.child.kill("SIGKILL");
  await f.exited;
  return "did not exit within " + ms + "ms; killed";
}
async function probe(h, t, tag) {
  const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
  const ids = { anchor: fresh("om_n"), other: fresh("om_n"), q: fresh("om_q") };
  const text = { anchor: "anchor chat " + ids.anchor, other: "other chat " + ids.other, q: "ordinary " + ids.q };
  const lock = join(h.stateDir, "worker.lock");
  const { f, outcome } = await open(h, t);
  if (outcome.type !== "activated") {
    const exit = await exited(f);
    const r = {
      outcome,
      exit,
      lock: existsSync(lock),
      applied: h.applied().slice(before.applied).map((a) => a.handle),
      requests: h.model.requests.length - before.requests,
      sent: h.outboundText().slice(before.outbound),
      log: f.log.join(""),
    };
    t.diagnostic(`${tag}: ${JSON.stringify({ ...r, log: undefined })}`);
    return r;
  }
  assert.equal(readFileSync(lock, "utf8"), String(f.child.pid), "the fallback process holds the writer lock");
  // The old sources by fresh event ids: the ledger's protection is by message
  // id, and a source served once on the ordinary path would be dropped by
  // Core's event dedup on a same-id redelivery — a false "protected".
  await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: fresh("evt_s1_") }) });
  await f.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.", { eventId: fresh("evt_u1_") }) });
  await f.request("emit", { appId: target.appId, event: privateEventFor(ids.anchor, `Remember ${text.anchor}. Reply OK.`) });
  await sleep(3000);
  await f.request("emit", { appId: target.appId, event: privateEventFor(ids.other, text.other, { chat: "oc_other" }) });
  await f.request("emit", { appId: other.appId, event: otherEvent(ids.q, text.q) });
  const q = await eventually(() => served(h, before.applied, "tq", text.q), "the other project's ordinary send", 30000).then(
    () => true,
    () => false,
  );
  const stalled = q ? null : await dump(h, f, before);
  await sleep(8000);
  await stop(f);
  const tp = h.applied().slice(before.applied).filter((a) => a.handle === "tp");
  const sent = h.outboundText().slice(before.outbound);
  const r = {
    outcome,
    lock: existsSync(lock),
    old: tp.some((a) => /WORD-s1|WORD-u1/.test(a.text)),
    anchor: tp.some((a) => a.text.includes(text.anchor)),
    otherChat: tp.some((a) => a.text.includes(text.other)),
    q,
    requests: h.model.requests.length - before.requests,
    replies: sent.filter((s) => /^(stored|recalled) /.test(s)),
    notices: sent.map((s) => NOTICE.exec(s)?.[1] ?? null).filter(Boolean),
    sent,
    stalled,
    tp: tp.map(textOf),
    log: f.log.join(""),
  };
  t.diagnostic(`${tag}: ${JSON.stringify({ ...r, log: undefined, stalled: undefined })}`);
  if (stalled) t.diagnostic(`${tag}: stalled:\n${stalled}`);
  return r;
}
// The two shapes of the packaged entry, kept apart. With the residual
// claude-routing.json (what an ordinary site leaves behind: the candidate era
// composed its route from that file) the entry composes again; without it the
// entry takes the path the E3b option shape takes — the switch the entry passes
// is dropped, so only the file's absence gets there.
const entryShapes = {
  "with the residual selection file": true,
  "without a selection file": false,
};
function residualSelection(h, on) {
  const path = join(h.stateDir, "claude-routing.json");
  if (on) writeFileSync(path, JSON.stringify(h.claudeSelection(h.handoverBinding)), { mode: 0o600 });
  else rmSync(path, { force: true });
}
const carriedIntact = async (h) => assert.deepEqual((await h.state()).carried, h.carriedBefore, "Core's Claude records changed");

// (a): Core's records present, the ledger gone or replaced, in both shapes. The
// original inode is moved aside (not copied over) so every case after it opens
// the file Core fixed.
test(
  "B (a), the packaged fallback entry with Core's records present: the ledger missing, then replaced by a byte-identical copy — in both entry shapes the old sources stay refused and the path is not written; a missing ledger fences the anchor chat alone, a replaced one fences every private source of the anchor project on the record; the other project serves",
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const kept = h.claudeLedger + ".kept";
    const findings = [];
    for (const [shape, selection] of Object.entries(entryShapes)) {
      residualSelection(h, selection);
      renameSync(h.claudeLedger, kept);
      {
        const r = await probe(h, t, `(a) missing / ${shape}`);
        assert.equal(r.outcome.type, "activated", r.outcome.error);
        assert.equal(existsSync(h.claudeLedger), false, "a ledger was created at the absent path");
        assert.equal(r.lock, false, "the lock was released");
        assert.deepEqual([r.old, r.anchor, r.requests, r.replies], [false, false, 0, []], "a source of the anchor chat was served");
        assert.equal(r.otherChat, true, "the anchor project's other chat was fenced without a reader");
        assert.equal(r.q, true, "the other project did not serve");
        assert.deepEqual(r.notices, [selection ? "claude_handover_ledger_replaced" : "claude_handover_without_route"]);
        await carriedIntact(h);
        findings.push(
          `missing / ${shape}: ${r.notices[0]}; anchor chat fenced (old sent, old uncertain, fresh: none served, 0 model requests), the anchor project's other chat ordinary, the other project ordinary, path not created`,
        );
      }
      // A byte-identical copy stands at the path; the original waits aside.
      copyFileSync(kept, h.claudeLedger + ".copy");
      renameSync(h.claudeLedger + ".copy", h.claudeLedger);
      const replacedBytes = readFileSync(h.claudeLedger);
      assert.notEqual(physical(h.claudeLedger), h.claudeBefore.identity, "the copy must be a different file");
      {
        const r = await probe(h, t, `(a) replaced / ${shape}`);
        assert.equal(r.outcome.type, "activated", r.outcome.error);
        assert.equal(r.lock, false, "the lock was released");
        assert.deepEqual([r.old, r.anchor, r.otherChat, r.requests, r.replies], [false, false, false, 0, []], "a private source of the anchor project was served");
        assert.equal(r.q, true, "the other project did not serve");
        assert.deepEqual(r.notices, [selection ? "claude_handover_ledger_replaced" : "claude_handover_without_route"]);
        assert.ok(readFileSync(h.claudeLedger).equals(replacedBytes), "the replaced file was written");
        await carriedIntact(h);
        findings.push(
          `replaced by a byte-identical copy / ${shape}: ${r.notices[0]}; every private source of the anchor project fenced on the record (other chat included), the other project ordinary, file bytes and inode unchanged`,
        );
      }
      rmSync(h.claudeLedger);
      renameSync(kept, h.claudeLedger);
      assert.equal(physical(h.claudeLedger), h.claudeBefore.identity);
    }
    residualSelection(h, false);
    t.diagnostic("(a) on the packaged fallback entry:\n  " + findings.join("\n  "));
  },
);

// G2: a bad ledger at the path, in both shapes. Each case is restored in place
// (the same inode), so the fixed identity holds for the cases after it. The
// expected gaps are the ones measured on 33bbd2e; when the product closes a
// gate the list differs and this test goes red on purpose — rewrite it then.
test(
  "B, G2 (gates as they stand on the candidate): a bad ledger at the path under the packaged fallback entry — with the residual selection file an unreadable or non-database ledger fails the plugin's activation for the whole site and an emptied one is adopted, the once-answered source running a Claude turn again; without the selection file every bad ledger only fences the anchor chat and the other project serves",
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    const original = readFileSync(h.claudeLedger);
    const originalMode = statSync(h.claudeLedger).mode % 0o1000;
    const fingerprint = (readable = true) => ({
      identity: physical(h.claudeLedger),
      size: statSync(h.claudeLedger).size,
      mtime: statSync(h.claudeLedger).mtimeMs,
      ...(readable ? { sha: digest(readFileSync(h.claudeLedger)) } : {}),
    });
    const restore = () => {
      chmodSync(h.claudeLedger, 0o600);
      writeFileSync(h.claudeLedger, original);
      chmodSync(h.claudeLedger, originalMode);
    };
    siteRestore(h, janitor(t));
    janitor(t).undo.push(restore);
    const gaps = [];
    const cases = {
      "unreadable (mode 000)": {
        apply: () => chmodSync(h.claudeLedger, 0o000),
        readable: false,
        undo: () => chmodSync(h.claudeLedger, 0o600),
      },
      "not a database": {
        apply: () => writeFileSync(h.claudeLedger, Buffer.alloc(original.length, 0x5a)),
        undo: restore,
      },
      "emptied in place": {
        apply: () => writeFileSync(h.claudeLedger, ""),
        undo: restore,
      },
    };
    const expected = {
      "with the residual selection file": {
        "unreadable (mode 000)": /unable to open database file/,
        "not a database": /file is not a database/,
        "emptied in place": null,
      },
      "without a selection file": {},
    };
    for (const [shape, selection] of Object.entries(entryShapes)) {
      residualSelection(h, selection);
      for (const [name, c] of Object.entries(cases)) {
        const tag = `G2 ${name} / ${shape}`;
        c.apply();
        const mutated = fingerprint(c.readable !== false);
        const mutatedBytes = c.readable !== false && existsSync(h.claudeLedger) ? readFileSync(h.claudeLedger) : null;
        const sidecarsBefore = ["-wal", "-shm", "-journal"].filter((suffix) => existsSync(h.claudeLedger + suffix));
        const r = await probe(h, t, tag);
        // What the run left at the path, measured before the undo: whether the
        // bad file was written (the pages that differ), and the SQLite sidecars
        // beside it. A written file is copied aside for a read-only look.
        const after = fingerprint(c.readable !== false);
        const sidecarList = () =>
          ["-wal", "-shm", "-journal"]
            .filter((suffix) => existsSync(h.claudeLedger + suffix))
            .map((suffix) => `${suffix} ${statSync(h.claudeLedger + suffix).size} bytes`);
        const sidecars = sidecarList();
        const written = JSON.stringify(after) !== JSON.stringify(mutated);
        const afterBytes = c.readable !== false && existsSync(h.claudeLedger) ? readFileSync(h.claudeLedger) : null;
        const pages = written && mutatedBytes && afterBytes ? changedPages(mutatedBytes, afterBytes) : [];
        let kept = null;
        if (written && afterBytes) {
          // Kept outside the site (R280_KEPT_DIR) when asked, for a read-only
          // look after the run; the site itself is removed at cleanup.
          const keptDir = process.env.R280_KEPT_DIR ?? h.base;
          mkdirSync(keptDir, { recursive: true });
          kept = join(keptDir, `written-${[shape, name].join(" / ").replace(/[^\w]+/g, "-")}.sqlite`);
          writeFileSync(kept, afterBytes);
        }
        const mark = `the bad file ${
          written
            ? `WRITTEN by the run (${pages.length} of ${Math.ceil(mutated.size / 4096)} pages differ; size ${mutated.size} -> ${after.size} bytes${after.mtime !== mutated.mtime ? `, mtime +${Math.round(after.mtime - mutated.mtime)} ms` : ""}; sidecars before the run ${JSON.stringify(sidecarsBefore)}, after ${JSON.stringify(sidecars)}${kept ? "; a copy kept at " + kept : ""})`
            : `not written (sidecars before the run ${JSON.stringify(sidecarsBefore)}, after ${JSON.stringify(sidecars)})`
        }`;
        c.undo();
        assert.equal(physical(h.claudeLedger), h.claudeBefore.identity, tag + ": the original ledger is back in place");
        assert.ok(readFileSync(h.claudeLedger).equals(original), tag + ": the original ledger's bytes are back");
        await carriedIntact(h);
        const refusal = expected[shape][name];
        if (refusal) {
          assert.equal(r.outcome.type, "refused", tag + ": expected the whole-site failure, got " + JSON.stringify(r.outcome));
          assert.match(r.outcome.error, refusal);
          assert.deepEqual([r.applied, r.requests, r.sent], [[], 0, []], tag + ": something was served");
          gaps.push(
            `${shape} / ${name}: G2 whole-site failure — the plugin's activation failed ("${r.outcome.error}"); process ${r.exit}; lock left: ${r.lock}; ${mark}; no project served (the other project included); protected sources not re-run`,
          );
        } else {
          assert.equal(r.outcome.type, "activated", tag + ": " + r.outcome.error);
          assert.equal(r.lock, false, tag + ": the lock was released");
          assert.equal(r.q, true, tag + ": the other project did not serve");
          if (name === "emptied in place" && selection) {
            // Adopted as a new ledger: the once-answered source is served again.
            assert.equal(r.old, false, tag + ": the old source took the ordinary path");
            assert.equal(r.replies.includes("stored WORD-s1"), true, tag + ": the once-answered source did not run a Claude turn");
            assert.ok(statSync(h.claudeLedger).size > 0, tag + ": the emptied ledger was not initialised");
            gaps.push(
              `${shape} / ${name}: G2 silent initialisation — the emptied file (same inode) was adopted and initialised to ${after.size} bytes; the once-answered source om_s1 RAN A CLAUDE TURN AGAIN (${r.requests} model request(s), reply ${JSON.stringify(r.replies)}); ${mark}; the other project ordinary`,
            );
          } else {
            assert.deepEqual([r.old, r.anchor, r.requests, r.replies], [false, false, 0, []], tag + ": a source of the anchor chat was served");
            assert.equal(r.otherChat, true, tag + ": the anchor project's other chat was fenced");
            assert.deepEqual(r.notices, ["claude_handover_without_route"], tag + ": the suspension code");
            gaps.push(
              `${shape} / ${name}: ${written ? "G2 silent rewrite (fenced shape)" : "not a gate here"} — activation succeeded, the anchor chat fenced on the record (${r.notices[0]}), ${mark}, the once-answered source not re-run (${r.requests} model request(s)), the anchor project's other chat and the other project ordinary`,
            );
          }
        }
        t.diagnostic(`${tag}: ${mark}`);
        t.diagnostic(`${tag}: log ${JSON.stringify(r.log.split("\n").filter((l) => /Cingcing/.test(l)).map((l) => l.replace(/^.*\[Cingcing\]/, "[Cingcing]")))}`);
      }
    }
    residualSelection(h, false);
    t.diagnostic("G2 on the packaged fallback entry:\n  " + gaps.join("\n  "));
  },
);

// (b): a residual selection naming the anchor project and the other project's
// own route: the packaged entry composes both (no misstop); without the
// selection file the other route is not composed and its new sources take the
// ordinary path. The other project's claim of the candidate's era is refused
// either way.
test(
  "B (b), the packaged fallback entry with a residual selection naming the anchor project and the other project's own Claude route: both routes compose; without the selection the other route is not composed and its new sources are ordinary — its old claim is refused either way",
  options,
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    // The first fallback run composes both routes from the residual selection;
    // the other project's source om_qc1 is claimed there (the packaged entry
    // is the same product entry, so its route writes the same ledger).
    const both = { projects: [h.handoverBinding, other], profile: h.profile(claudeExecutable, h.model.endpoint) };
    writeFileSync(join(h.stateDir, "claude-routing.json"), JSON.stringify(both), { mode: 0o600 });
    const before = { applied: h.applied().length, requests: h.model.requests.length, outbound: h.outbound().length };
    const first = await open(h, t);
    assert.equal(first.outcome.type, "activated", first.outcome.error);
    // The other project's own route under the packaged entry: composed again.
    await first.f.request("emit", { appId: other.appId, event: otherEvent("om_qc1", "Remember WORD-qc1. Reply OK.") });
    const qc1Replied = await eventually(() => h.outboundText().slice(before.outbound).includes("stored WORD-qc1"), "a Claude reply for the other project", 90000).then(() => true, () => false);
    if (!qc1Replied) throw new Error("the other project's route did not answer under the packaged entry\n" + (await dump(h, first.f, before)));
    assert.equal(h.outboundText().at(-1), "stored WORD-qc1");
    assert.equal(served(h, before.applied, "tq", "Remember WORD-qc1. Reply OK."), false, "the other project's route was stopped: its source fell to the ordinary path");
    await first.f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: "evt_fresh_s1" }) });
    await sleep(3000);
    await stop(first.f);
    assert.equal(h.model.requests.length, before.requests + 1, "only the other project's new source ran a turn");
    const after = await h.ledger(h.claudeLedger);
    assert.deepEqual(after.tables.claude_dm_sources.filter((c) => c.project === "q").map((c) => c.message_id), ["om_qc1"]);
    // Without the selection file: the other route is not composed.
    rmSync(join(h.stateDir, "claude-routing.json"));
    const second = await open(h, t);
    assert.equal(second.outcome.type, "activated", second.outcome.error);
    const mark = { applied: h.applied().length, requests: h.model.requests.length, outbound: h.outbound().length };
    // The old claim by a fresh event id (the protection is by message id).
    await second.f.request("emit", { appId: other.appId, event: privateEventFor("om_qc1", "Remember WORD-qc1. Reply OK.", { chat: "oc_other", actor: other.ownerId, eventId: "evt_qc1_again" }) });
    await second.f.request("emit", { appId: other.appId, event: otherEvent("om_qc2", "Remember WORD-qc2. Reply OK.") });
    await eventually(() => served(h, mark.applied, "tq", "Remember WORD-qc2. Reply OK."), "the other project's new source is ordinary without its route", 30000);
    await sleep(2000);
    await stop(second.f);
    assert.equal(h.model.requests.length, mark.requests, "a Claude turn ran without a composed route");
    assert.equal(served(h, mark.applied, "tq", "Remember WORD-qc1. Reply OK."), false, "the other project's old claim was served on the ordinary path");
    t.diagnostic(
      `(b) packaged entry: with the selection file both routes composed (other project's source ran a Claude turn, no ordinary send); without it the other route is not composed (new source ordinary), its old claim refused`,
    );
  },
);

// (a) with (b), R3: the packaged entry composed the other project's own route
// from a residual selection naming both projects, and om_qc1 is a claim of
// that era (the test above). With the ledger gone, that source must stay
// refused. Red evidence on a tree where it is served again: Core's record
// names no binding of the other project, and a missing ledger leaves no
// record-only reader.
test(
  "B (a)+(b) R3, the packaged fallback entry: the other project's already-answered source om_qc1 must stay refused once the ledger is missing — red evidence on a tree where it is served again",
  { ...options, timeout: 300000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    assert.ok(
      (await h.ledger(h.claudeLedger)).tables.claude_dm_sources.some((c) => c.project === "q" && c.message_id === "om_qc1"),
      "om_qc1 must be a claim of the other project's era (the (b) test runs first)",
    );
    const kept = h.claudeLedger + ".kept";
    const again = {};
    renameSync(h.claudeLedger, kept);
    try {
      for (const [shape, selection] of Object.entries(entryShapes)) {
        const path = join(h.stateDir, "claude-routing.json");
        if (selection)
          writeFileSync(path, JSON.stringify({ projects: [h.handoverBinding, other], profile: h.profile(claudeExecutable, h.model.endpoint) }), { mode: 0o600 });
        else rmSync(path, { force: true });
        const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
        const qFresh = fresh("om_q");
        const { f, outcome } = await open(h, t);
        assert.equal(outcome.type, "activated", outcome.error);
        await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: fresh("evt_s1_") }) });
        await f.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.", { eventId: fresh("evt_u1_") }) });
        await f.request("emit", { appId: other.appId, event: privateEventFor("om_qc1", "Remember WORD-qc1. Reply OK.", { chat: "oc_other", actor: other.ownerId, eventId: fresh("evt_qc1_") }) });
        await sleep(3000);
        await f.request("emit", { appId: other.appId, event: otherEvent(qFresh, "ordinary " + qFresh) });
        const qServed = await eventually(() => served(h, before.applied, "tq", "ordinary " + qFresh), "the other project's new source", 30000).then(() => true, () => false);
        await sleep(8000);
        await stop(f);
        const tp = h.applied().slice(before.applied).filter((a) => a.handle === "tp");
        const sent = h.outboundText().slice(before.outbound);
        assert.equal(existsSync(h.claudeLedger), false, "a ledger was created at the absent path");
        assert.deepEqual([tp.some((a) => /WORD-s1|WORD-u1/.test(a.text)), qServed], [false, true], "the anchor chat was not fenced, or the other project did not serve");
        again[shape] = served(h, before.applied, "tq", "Remember WORD-qc1. Reply OK.");
        t.diagnostic(
          `R3 ${shape}: the other project's already-answered source om_qc1 ` +
            (again[shape] ? "WAS SERVED AGAIN on the ordinary path" : "was refused") +
            `; notices ${JSON.stringify(sent.map((s) => NOTICE.exec(s)?.[1] ?? null).filter(Boolean))}; model requests ${before.requests} -> ${h.model.requests.length}`,
        );
      }
    } finally {
      rmSync(join(h.stateDir, "claude-routing.json"), { force: true });
      renameSync(kept, h.claudeLedger);
    }
    assert.equal(physical(h.claudeLedger), h.claudeBefore.identity);
    assert.deepEqual(again, Object.fromEntries(Object.keys(entryShapes).map((k) => [k, false])), "R3: an already-answered source of the other project was served again on the ordinary path once the ledger is missing");
  },
);
