// Layer B of the rollback review on the five release-layer revisions (line A:
// 0c405f7 -> aa62cda -> dfeaaf1 -> 276d038 -> a95fa1a, baseline b9c681d): the
// formal paired fallback entry (scripts/release/owner-pilot-fallback.mjs) as a
// process, bundled with bundleOwnerPair's exact options and the site baked in,
// started over the exact code path the installed loader takes — activate(host)
// -> activatePlugin(host, {claudeRouting: rollbackClaudeRouting(site)}) with
// nothing else — on a site that carries Core's Claude records: a fixed
// claudeLedger, the owner pilot's anchor, a handover in effect, claims and
// receipts of the candidate's era, and a residual claude-routing.json. The
// harness is test/claude-r280-rollback-review-fallback-entry.test.mjs's (the
// baseline measurement), with the staged record the revised prepare and seal
// write: claudeLedgerId (the ledger Core fixed before the release, or null),
// claudeRoutingSelection (the projects the selection file named at prepare),
// activeProjects and projectId, and the seal's claude-ledger-evidence.json for
// a ledger the approved candidate created.
//
// Stood in, and why: the test process is not the Orca host, so owner-pilot-
// site.mjs's assertHost and its loader path are replaced; the Feishu SDK and
// the Orca CLI are fixtures (receipt ids unique per worker process). Every
// other guard of the entry is the real one. The real Claude Code 2.1.81 CLI
// answers the isolated loopback model, the real context worker opens Core's
// ledger. Nothing reaches a host, Feishu, a model or a production site.
//
// What is measured, per the coordinator's gates (G1 = R1 + R2, G2 = R3):
//   R1  a residual selection naming the target only: the target is never
//       re-composed; with a handover in effect its anchor chat is fenced on the
//       record (one owner notice), without one its new sources are ordinary;
//       old claims stay refused either way;
//   R2  a residual selection naming the target and an independent project the
//       staged record attributes: only the independent route composes;
//   scope  a selection naming a project the record cannot attribute refuses the
//       activation before anything serves;
//   R3  the ledger gone, replaced, unreadable, not a database or emptied, in
//       both staged shapes (existing ledger / candidate-created): refused
//       before activatePlugin, no lock, no write, nothing served, nothing
//       re-run — against the baseline, where the entry composed again and the
//       product's own activation failed the site or adopted an emptied file.
// The product entry's own G2 (activatePlugin with a selection and a bad
// ledger) is not judged here: the fallback refuses before it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
import { ledgerSnapshot } from "./fixtures/sqlite-ledger-dump.mjs";
import { startLabWorker } from "./fixtures/installed-loader-lab.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const driver = join(root, "test", "fixtures", "fallback-entry-driver.mjs");
// The revised entry scopes its Claude composition from the staged record.
const scopedEntry = readFileSync(join(root, "scripts", "release", "owner-pilot-fallback.mjs"), "utf8").includes("rollbackClaudeRouting");
// The tree under test, as the B cases name it (a git archive carries no SHA).
const treeLabel = process.env.R280_TREE_LABEL ?? "a95fa1a";
// 33b1a4c: a retained independent route keeps the target's anchor fence.
const anchorFenceBesideRoute = readFileSync(join(root, "src", "managed-claude-routing.mjs"), "utf8").includes("composeManagedClaudeRouting");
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
  skip: !scopedEntry
    ? "the fallback entry does not scope its Claude composition from the staged record (before aa62cda); see claude-r280-rollback-review-fallback-entry.test.mjs"
    : claudeExecutable
      ? false
      : "Claude Code 2.1.81 is not installed",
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
const otherEvent = (messageId, text) => privateEventFor(messageId, text, { chat: "oc_other", actor: other.ownerId });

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

// One stopped site for the whole file, carrying Core's Claude records as a
// second release of the paired line finds them: the ledger Core fixed in the
// generation before this release (era 0, the same product entry composing the
// anchor project's route through its handoff and the other project's plain
// binding), a prepare that records that ledger's identity and the projects the
// operator's selection file names, and the candidate's era (era 1): om_s1
// answered (sent), om_u1's reply outcome unknown (uncertain), the other
// project's om_qc1 answered by its own route (sent). The pair is then bundled
// three times, each with the staged record of one prepare shape baked in.
async function harness() {
  if (site) return site;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "claude-r280-review-record-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"),
    stage = join(base, "stage"),
    stateDir = join(home, ".local", "share", "cingcing"),
    claudeLedger = join(stateDir, "managed-claude.sqlite"),
    core = join(stateDir, "conversations.sqlite"),
    candidate = join(stage, "candidate"),
    retiredCandidate = join(stage, "candidate-retired"),
    oldRoot = join(stage, "original"),
    retiredRoot = join(stage, "original-retired"),
    hostProfile = join(stage, "profile"),
    hostBin = join(stage, "host", "bin"),
    backup = join(stage, "postpilot-backup");
  // One bundle directory per staged record: the entry checks its own.
  const fallbacks = { recorded: join(stage, "rollback"), fresh: join(stage, "rollback-fresh"), target: join(stage, "rollback-target") };
  for (const dir of [stateDir, candidate, oldRoot, join(hostProfile, "plugins-data"), hostBin, backup, ...Object.values(fallbacks)])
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
    return { type: "text", text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + (/WORD-[\w]+/i.exec(wire)?.[0] ?? "none") };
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
  const outboundText = () => outbound().map((o) => JSON.parse(o.data.content).text ?? null);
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
  const claudeSelection = (proj, ...more) => ({ projects: [proj, ...more], profile: profile(claudeExecutable, model.endpoint) });
  const handoverBinding = { ...target, handoff };
  // One generation of the product entry over this site: composes the routes the
  // selection names, optionally serves, and stops by its own close.
  const era = async (bindings, serve) => {
    const c = launch(join(root, "src", "main.mjs"), "candidate");
    await c.request("activate", { options: { claudeRouting: claudeSelection(...bindings) } }, "candidate activated");
    for (const appId of [target.appId, other.appId]) await c.wait((m) => m.type === "connected" && m.appId === appId, appId + " connection");
    if (serve) await serve(c);
    // The context worker's pid is part of what the staged record and the seal's
    // evidence name; it is asked while the generation is live.
    const context = serve ? await c.request("context", { projectIds: ["p", "q"] }) : null;
    if (context) assert.equal(context.status, "ready");
    await c.request("deactivate", {}, "candidate stopped");
    await c.exited;
    await eventually(async () => {
      const launches = (await ledger(claudeLedger))?.tables.managed_launches ?? [];
      return launches.every((l) => l.state === "stopped");
    }, "the generation's launches stopped by its own close", 90000);
    assert.equal(existsSync(join(stateDir, "worker.lock")), false);
    return context;
  };
  // Era 0: the generation before this release, composing both routes once —
  // the ledger exists and Core has fixed it before any prepare.
  await era([handoverBinding, other]);
  // Prepare: the operator's selection file names both projects; prepare records
  // the ledger Core fixed and the projects the file names (stage-owner-pilot's
  // claudeSelectionProjectIds).
  const selectionFile = join(stateDir, "claude-routing.json");
  const claudeRoutingSelection = [target.projectId, other.projectId];
  // The candidate's era: the anchor project's om_s1 answered, om_u1's reply
  // outcome unknown; the other project's own route answers om_qc1.
  const context = await era([handoverBinding, other], async (c) => {
    assert.equal((await c.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.") })).status, "received");
    await eventually(() => outboundText().includes("stored WORD-s1"), "the sent receipt", 90000);
    await c.request("fail-next-sends", { n: 1 });
    assert.equal((await c.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.") })).status, "received");
    await eventually(async () => (await ledger(claudeLedger))?.tables.managed_deliveries?.some((d) => d.state === "uncertain"), "the uncertain delivery", 90000);
    assert.equal((await c.request("emit", { appId: other.appId, event: otherEvent("om_qc1", "Remember WORD-qc1. Reply OK.") })).status, "received");
    await eventually(() => outboundText().includes("stored WORD-qc1"), "the other project's reply", 90000);
  });
  const left = await state();
  const claudeLedgerId = identity(claudeLedger);
  assert.equal(left.carried.claudeLedger?.fileId, sha(claudeLedgerId), "Core fixed the ledger by its physical identity");
  writeFileSync(join(stateDir, "credential-intents.json"), JSON.stringify({ version: 1, keys: {} }));
  const common = {
    stage, home, hostPid: process.pid, runtimeId: "fixture-claude-r280-review-record", initialSchema: 6,
    stateDir, stateDirId: identity(stateDir, true), sqliteId: identity(core),
    candidate, candidateId: identity(candidate, true), retiredCandidate,
    oldRoot, oldRootId: identity(oldRoot, true), retiredRoot,
    oldWorker: context.pid, oldContext: context.contextPid, hostProfile,
    cliHash: sha(readFileSync(join(root, "src", "cli.mjs"))),
    projectId: target.projectId, activeProjects: left.projects.map((p) => p[0]),
  };
  // The staged records, one per bundle directory. "recorded": prepare found
  // the ledger Core fixed (no seal evidence may stand beside it). "fresh":
  // prepare recorded that no ledger existed, and the seal qualified the one the
  // candidate created (the evidence file, toggled per test). "target": a
  // prepare whose selection file named the target only.
  const specs = {
    recorded: { ...common, claudeLedgerId, claudeRoutingSelection, fallback: fallbacks.recorded },
    fresh: { ...common, claudeLedgerId: null, claudeRoutingSelection, fallback: fallbacks.fresh },
    target: { ...common, claudeLedgerId, claudeRoutingSelection: [target.projectId], fallback: fallbacks.target },
  };
  const define = (spec) => ({ __CINGCING_OWNER_SITE__: JSON.stringify(spec) });
  await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-entry.mjs"], outfile: join(candidate, "main.mjs"), define: define(specs.recorded), plugins: [standIns()] });
  for (const spec of Object.values(specs)) {
    await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-fallback.mjs"], outfile: join(spec.fallback, "main.mjs"), define: define(spec), plugins: [standIns()] });
    for (const entryPoint of ["src/managed-claude-routing.mjs", "src/context-worker.mjs"])
      await build({ ...sidecar, entryPoints: [entryPoint], outfile: join(spec.fallback, entryPoint.split("/").pop()) });
    copyFileSync(join(root, "src", "cli.mjs"), join(spec.fallback, "cli.mjs"));
  }
  copyFileSync(join(root, "src", "cli.mjs"), join(oldRoot, "cli.mjs"));
  renameSync(oldRoot, retiredRoot);
  renameSync(candidate, retiredCandidate);
  writeFileSync(join(hostProfile, "plugins-data", "audit.log"), ["attempt", "ok"].map((outcome) => JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "fixture", outcome })).join("\n") + "\n");
  writeFileSync(join(stage, "candidate-attempt.json"), JSON.stringify({ pid: context.pid, hostPid: process.pid }));
  const writer = { stage, sqliteId: common.sqliteId, pid: context.pid, contextPid: context.contextPid };
  writeFileSync(join(stage, "candidate-writer.json"), JSON.stringify(writer));
  const files = {};
  for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
    copyFileSync(join(stateDir, name), join(backup, name));
    files[name] = sha(readFileSync(join(backup, name)));
  }
  writeFileSync(join(backup, "handoff.json"), JSON.stringify({ stage, runtimeId: common.runtimeId, files, attempted: true, schema: 6 }));
  // The seal's receipt (seal-rollback's claude-ledger-evidence.json): written
  // only for the "fresh" record; the evidence's ledgerFileId is Core's fileId
  // of the very file at the path, the writer the candidate's, provably exited.
  const evidenceFile = join(stage, "claude-ledger-evidence.json");
  const evidence = (on) => {
    if (!on) return rmSync(evidenceFile, { force: true });
    writeFileSync(
      evidenceFile,
      JSON.stringify({
        stage,
        stateDirId: common.stateDirId,
        sqliteId: common.sqliteId,
        runtimeId: common.runtimeId,
        ledgerFileId: sha(claudeLedgerId),
        writer: { pid: writer.pid, contextPid: writer.contextPid },
        time: new Date().toISOString(),
      }),
      { flag: "wx", mode: 0o600 },
    );
  };
  site = Object.freeze({
    base, stage, home, stateDir, stateFile, claudeLedger, core, model, specs, fallbacks, selectionFile, evidence,
    applied, outbound, outboundText, state, ledger, writer,
    claudeBefore: await ledger(claudeLedger),
    claudeBytes: readFileSync(claudeLedger),
    carriedBefore: left.carried,
    start: (variant) => launch(join(specs[variant].fallback, "main.mjs"), "fallback"),
    claudeSelection,
    handoverBinding,
    profile,
  });
  return site;
}

// Starts one staged record's fallback entry, waits for both connections.
async function open(h, t, variant) {
  const f = h.start(variant);
  janitor(t).live.push(f);
  const outcome = await f.request("activate", {}, "fallback activated");
  t.diagnostic(`fallback activation (${variant}): ${outcome.type} ${outcome.error ?? ""}`);
  if (outcome.type === "activated")
    for (const appId of [target.appId, other.appId]) await f.wait((m) => m.type === "connected" && m.appId === appId, appId + " connection");
  return { f, outcome };
}
async function stop(f) {
  await f.request("deactivate", {}, "fallback stopped");
  await f.exited;
}
// Per-test undo: what a test leaves running, locked, renamed or written is put
// back when the test ends, pass or fail. The site is one for the whole file.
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
// original comes back over whatever stands there), no selection file, no
// evidence, no copy.
const siteRestore = (h, j) =>
  j.undo.push(() => {
    rmSync(h.selectionFile, { force: true });
    h.evidence(false);
    const kept = h.claudeLedger + ".kept";
    if (existsSync(kept)) {
      rmSync(h.claudeLedger, { force: true });
      renameSync(kept, h.claudeLedger);
    }
    rmSync(h.claudeLedger + ".copy", { force: true });
    chmodSync(h.claudeLedger, 0o600);
  });
const residual = (h, selection) => {
  if (selection) writeFileSync(h.selectionFile, JSON.stringify(selection), { mode: 0o600 });
  else rmSync(h.selectionFile, { force: true });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A terminal send since a mark whose NEW message carries the text (the owner
// prompt quotes the chat's history first; the new message is its own object).
const served = (h, mark, handle, text) =>
  h.applied().slice(mark).some((a) => a.handle === handle && a.text.includes(JSON.stringify({ text }).slice(0, -1)));
async function dump(h, f, before = {}) {
  const s = await h.state();
  const l = await h.ledger(h.claudeLedger);
  return [
    "applied: " + JSON.stringify(h.applied().slice(before.applied ?? 0).map((a) => [a.handle, textOf(a)])),
    "outbound: " + JSON.stringify(h.outboundText().slice(before.outbound ?? 0)),
    "model requests: " + h.model.requests.length,
    "unhandled: " + JSON.stringify((f?.received ?? []).filter((m) => m.type === "unhandledRejection")),
    "Core deliveries: " + JSON.stringify(s.deliveries.slice(-8)),
    "ledger: " + JSON.stringify({
      deliveries: l?.tables.managed_deliveries.map((d) => [d.outbox_id.slice(0, 8), d.state, d.blocked_code]),
      claims: l?.tables.claude_dm_sources.map((c) => [c.project, c.message_id]),
      launches: l?.tables.managed_launches.map((x) => x.state),
    }),
    "log: " + (f?.log.join("") ?? "").split("\n").filter((l) => /Cingcing|rror/.test(l)).slice(-24).join("\n"),
  ].join("\n");
}
let serial = 100;
const fresh = (prefix) => prefix + ++serial;
// The text of the NEW message an ordinary-path send carries (the owner prompt
// quotes the chat's history first; the new message is its own JSON object).
const textOf = (a) => /\{"text":"([^"]*)","chatId"/.exec(a.text)?.[1] ?? /"text":"([^"]*)"/.exec(a.text)?.[1] ?? a.text.slice(0, 40);
const NOTICE = /Claude 私聊路由已暂停（([a-z_]+)）：/;
async function exited(f, ms = 20000) {
  const result = await Promise.race([f.exited, sleep(ms).then(() => null)]);
  if (result !== null) return "exited " + (result.code ?? result.signal);
  f.child.kill("SIGKILL");
  await f.exited;
  return "did not exit within " + ms + "ms; killed";
}
// One fallback run, observed from outside. The old sources come first by fresh
// event ids (the ledger's protection is by message id; a source served once on
// the ordinary path would be dropped by Core's dedup on a same-id redelivery —
// a false "protected"): the anchor project's sent and uncertain ones, and the
// other project's answered one. Then a fresh anchor-chat source; after a grace
// period a fresh source in another chat of the anchor project and a fresh
// source of the other project, whose service proves the ingress is live; then a
// longer grace in which any late Claude launch would show.
async function probe(h, t, tag, variant, { qRoute = false } = {}) {
  const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
  const ids = { anchor: fresh("om_n"), other: fresh("om_n"), q: fresh("om_qn") };
  // The sources' texts as sent (the ordinary path quotes the new message in
  // its own JSON object; the Claude route's reply is "stored <word>").
  const text = {
    anchor: `Remember anchor chat ${ids.anchor}. Reply OK.`,
    other: "other chat " + ids.other,
    q: `Remember WORD-${ids.q}. Reply OK.`,
  };
  const qReply = "stored WORD-" + ids.q;
  const lock = join(h.stateDir, "worker.lock");
  const { f, outcome } = await open(h, t, variant);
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
  await f.request("emit", { appId: target.appId, event: privateEventFor("om_s1", "Remember WORD-s1. Reply OK.", { eventId: fresh("evt_s1_") }) });
  await f.request("emit", { appId: target.appId, event: privateEventFor("om_u1", "Remember WORD-u1. Reply OK.", { eventId: fresh("evt_u1_") }) });
  await f.request("emit", { appId: other.appId, event: privateEventFor("om_qc1", "Remember WORD-qc1. Reply OK.", { chat: "oc_other", actor: other.ownerId, eventId: fresh("evt_qc1_") }) });
  await f.request("emit", { appId: target.appId, event: privateEventFor(ids.anchor, text.anchor) });
  await sleep(3000);
  await f.request("emit", { appId: target.appId, event: privateEventFor(ids.other, text.other, { chat: "oc_other" }) });
  await f.request("emit", { appId: other.appId, event: otherEvent(ids.q, text.q) });
  // The other project's fresh source: a Claude turn when its route composes,
  // an ordinary send otherwise.
  const qLive = await eventually(
    () => (qRoute ? h.outboundText().slice(before.outbound).includes(qReply) : served(h, before.applied, "tq", text.q)),
    qRoute ? "the other project's Claude turn" : "the other project's ordinary send",
    90000,
  ).then(
    () => true,
    () => false,
  );
  const stalled = qLive ? null : await dump(h, f, before);
  await sleep(8000);
  await stop(f);
  const tp = h.applied().slice(before.applied).filter((a) => a.handle === "tp");
  const tq = h.applied().slice(before.applied).filter((a) => a.handle === "tq");
  const sent = h.outboundText().slice(before.outbound);
  const r = {
    outcome,
    lock: existsSync(lock),
    old: tp.concat(tq).some((a) => /WORD-s1|WORD-u1|WORD-qc1/.test(a.text)),
    anchor: served(h, before.applied, "tp", text.anchor),
    otherChat: served(h, before.applied, "tp", text.other),
    q: qLive,
    qId: ids.q,
    qOrdinary: served(h, before.applied, "tq", text.q),
    requests: h.model.requests.length - before.requests,
    replies: sent.filter((s) => /^(stored|recalled) /.test(s)),
    notices: sent.map((s) => NOTICE.exec(s)?.[1] ?? null).filter(Boolean),
    sent,
    stalled,
    tp: tp.map(textOf),
    tq: tq.map(textOf),
    log: f.log.join(""),
  };
  t.diagnostic(`${tag}: ${JSON.stringify({ ...r, log: undefined, stalled: undefined })}`);
  if (stalled) t.diagnostic(`${tag}: stalled:\n${stalled}`);
  return r;
}
const carriedIntact = async (h) => assert.deepEqual((await h.state()).carried, h.carriedBefore, "Core's Claude records changed");
const onlyAdded = (tables) => Object.values(tables).every((d) => d.removed === 0);
const receipts = (snapshot) => snapshot.tables.managed_deliveries.map((d) => [d.outbox_id, d.state]).sort();
const claims = (snapshot) => snapshot.tables.claude_dm_sources.map((c) => [c.project, c.message_id]).sort();

// R1: a residual selection naming the target only (and, the same branch, no
// selection file at all). The entry passes claudeRouting:false — the target is
// never re-composed — and with the handover in effect the anchor chat is fenced
// on the record: its new sources are not served either, the owner is told once.
// Old claims stay refused by the ledger, in both projects. Green on the
// revised entry; on the baseline the selection file re-composed the route.
test(
  `B (${treeLabel}) R1: with a residual selection naming the target only, and with no selection file, the fallback never re-composes the target — the anchor chat is fenced on the record with one owner notice (handover in effect), every old claim of both projects stays refused, the anchor project's other chat and the other project serve ordinarily, no Claude turn runs, the ledger keeps its rows`,
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const findings = [];
    for (const [shape, selection] of [
      ["residual selection naming the target only", h.claudeSelection(h.handoverBinding)],
      ["no selection file", null],
    ]) {
      const start = await h.ledger(h.claudeLedger), startBytes = readFileSync(h.claudeLedger);
      residual(h, selection);
      const r = await probe(h, t, `R1 / ${shape}`, "recorded");
      assert.equal(r.outcome.type, "activated", r.outcome.error);
      assert.equal(r.lock, false, "the lock was released");
      assert.deepEqual([r.old, r.anchor, r.qOrdinary, r.requests, r.replies], [false, false, true, 0, []], `${shape}: a protected source was served, or the other project did not serve ordinarily`);
      assert.equal(r.otherChat, true, `${shape}: the anchor project's other chat was fenced`);
      assert.deepEqual(r.notices, ["claude_handover_without_route"], `${shape}: the suspension code`);
      const after = await h.ledger(h.claudeLedger);
      assert.equal(after.identity, start.identity, "the Claude ledger is the same file");
      const pages = changedPages(startBytes, readFileSync(h.claudeLedger));
      assert.ok(pages.every((page) => page === 1), `${shape}: a page other than the header page differs`);
      assert.deepEqual(changedTables(start, after), {}, `${shape}: a Claude ledger row changed`);
      await carriedIntact(h);
      const s = await h.state();
      assert.deepEqual(s.deliveries.filter((d) => ["om_s1", "om_u1", "om_qc1"].includes(d[2])).map((d) => d[2]), [], `${shape}: a refused source has a Core delivery`);
      findings.push(`${shape}: activated (claudeRouting:false); anchor chat fenced (${r.notices[0]}), fresh anchor source not served; om_s1/om_u1/om_qc1 by fresh event ids not served, no Core delivery; anchor project's other chat ordinary; other project ordinary; 0 model requests; ledger rows unchanged, pages ${JSON.stringify(pages)}`);
    }
    residual(h, null);
    t.diagnostic(`R1 on the ${treeLabel} packaged fallback entry:\n  ` + findings.join("\n  "));
  },
);

// R2: a residual selection naming the target and the other project's own
// route, both attributed by the staged record. Only the other route composes:
// its fresh source runs a Claude turn, every old claim stays refused, the
// receipts of the candidate's era keep their states, and the ledger only gains
// the other project's new rows. What the target's own fresh sources do is
// recorded: before 33b1a4c the composed branch (main.mjs `if (selection)`)
// carried no fence for the target, so with the handover in effect they took
// the ordinary path — unlike R1, where the same sources are fenced with one
// owner notice; since 33b1a4c (composeManagedClaudeRouting) the anchor chat is
// fenced beside the retained route, as in R1.
test(
  `B (${treeLabel}) R2: with a residual selection naming the target and the other project's own route (attributed at prepare), only the other route composes — the other project's fresh source runs a Claude turn, the other project's old claim stays refused, the candidate's receipts keep their states and the ledger only gains rows; the target's fresh sources are recorded (ordinary before 33b1a4c, the anchor chat fenced since, where R1 fences them too)`,
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const start = await h.ledger(h.claudeLedger), startBytes = readFileSync(h.claudeLedger);
    residual(h, h.claudeSelection(h.handoverBinding, other));
    const r = await probe(h, t, "R2 / recorded", "recorded", { qRoute: true });
    assert.equal(r.outcome.type, "activated", r.outcome.error);
    assert.equal(r.lock, false, "the lock was released");
    assert.equal(r.q, true, "the other project's route did not answer its fresh source");
    assert.equal(r.qOrdinary, false, "the other project's fresh source fell to the ordinary path");
    assert.deepEqual([r.old, r.requests], [false, 1], "a protected source was served, or more than the other project's turn ran");
    assert.equal(r.replies.length, 1, "the replies: " + JSON.stringify(r.replies));
    assert.equal(r.replies[0], "stored WORD-" + r.qId, "the reply is the other project's");
    // What the target's own new sources did under a composed independent route:
    // since 33b1a4c (the coordination line's ruling) the anchor chat is fenced
    // beside that route, as under R1; before it, the route composed q's binding
    // alone and the target's sources were recorded, not judged.
    if (anchorFenceBesideRoute) {
      assert.equal(r.anchor, false, "the target's anchor chat was served beside the retained route");
      assert.deepEqual(r.notices, ["claude_handover_without_route"], "the suspension notice beside the retained route");
      assert.equal(r.otherChat, true, "the target's other chat was not served beside the retained route");
    }
    const targetSources = `anchor chat ${r.anchor ? "ORDINARY (sent to the terminal)" : "fenced (not sent)"}, other chat ${r.otherChat ? "ordinary (sent)" : "not served"}; notices ${JSON.stringify(r.notices)}`;
    const after = await h.ledger(h.claudeLedger);
    assert.equal(after.identity, start.identity, "the Claude ledger is the same file");
    const tables = changedTables(start, after);
    const pages = changedPages(startBytes, readFileSync(h.claudeLedger));
    t.diagnostic(`R2: pages ${JSON.stringify(pages)}; tables ${JSON.stringify(tables)}`);
    assert.ok(onlyAdded(tables), "a row was removed or changed: " + JSON.stringify(tables));
    assert.deepEqual(receipts(after).filter(([id]) => receipts(start).some(([s]) => s === id)), receipts(start), "a receipt of the candidate's era changed");
    // The claims the run added: exactly the other project's fresh source.
    const added = claims(after).filter((c) => !claims(start).some((s) => s[0] === c[0] && s[1] === c[1]));
    assert.deepEqual(added, [[other.projectId, r.qId]], "the claims added");
    await carriedIntact(h);
    t.diagnostic(
      `R2 on the ${treeLabel} packaged fallback entry: the other route composed alone — its fresh source ${r.qId} ran one Claude turn (${r.requests} model request), reply ${JSON.stringify(r.replies)}; om_s1/om_u1/om_qc1 not served; the target's fresh sources: ${targetSources}; receipts kept ${JSON.stringify(receipts(start).map(([, s]) => s))}; claims kept, one added for q`,
    );
  },
);

// Scope: a residual selection naming a project the staged record cannot
// attribute. The entry refuses the activation before anything serves: the
// whole site stays down, nothing is written — refuse instead of guessing.
test(
  `B (${treeLabel}) scope: a residual selection naming a project prepare never attributed refuses the fallback's activation before anything serves — no lock, no write, no CLI call, both projects unserved`,
  options,
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
    const bytes = readFileSync(h.claudeLedger);
    residual(h, h.claudeSelection(h.handoverBinding, other));
    const r = await probe(h, t, "scope / target-only record", "target");
    assert.equal(r.outcome.type, "refused", "expected the refusal, got " + JSON.stringify(r.outcome));
    assert.match(r.outcome.error, /not attributable to the staged scope/);
    assert.equal(r.lock, false, "the lock was left behind");
    assert.deepEqual([r.applied, r.requests, r.sent], [[], 0, []], "something was served");
    assert.ok(readFileSync(h.claudeLedger).equals(bytes), "the ledger was written");
    await carriedIntact(h);
    t.diagnostic(`scope: refused "${r.outcome.error}"; process ${r.exit}; lock left: ${r.lock}; nothing served (the other project included); ledger bytes unchanged`);
  },
);

// The staged record "existing ledger" (prepare found the ledger Core fixed):
// a ledger missing, replaced by a byte-identical copy, unreadable, not a
// database, or emptied in place. Refused before activatePlugin with a typed
// reason; the file is neither written nor initialised; nothing serves. On the
// baseline entry the same files were composed against (missing, replaced),
// failed the plugin's activation with a raw sqlite error (unreadable, not a
// database) or were adopted as a new ledger (emptied): G2.
test(
  `B (${treeLabel}) R3, prepare recorded an existing ledger: a ledger missing, replaced by a byte-identical copy, unreadable, not a database or emptied in place refuses the fallback's activation before activatePlugin — typed reason, no lock, the file neither written nor initialised, nothing served and nothing re-run`,
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const original = readFileSync(h.claudeLedger);
    const originalMode = statSync(h.claudeLedger).mode % 0o1000;
    const fingerprint = (readable = true) => ({
      identity: physical(h.claudeLedger),
      size: existsSync(h.claudeLedger) ? statSync(h.claudeLedger).size : null,
      mtime: existsSync(h.claudeLedger) ? statSync(h.claudeLedger).mtimeMs : null,
      ...(readable && existsSync(h.claudeLedger) ? { sha: digest(readFileSync(h.claudeLedger)) } : {}),
    });
    const restore = () => {
      chmodSync(h.claudeLedger, 0o600);
      writeFileSync(h.claudeLedger, original);
      chmodSync(h.claudeLedger, originalMode);
    };
    janitor(t).undo.push(restore);
    residual(h, h.claudeSelection(h.handoverBinding, other));
    const kept = h.claudeLedger + ".kept";
    const cases = {
      "missing (moved aside)": {
        apply: () => renameSync(h.claudeLedger, kept),
        undo: () => renameSync(kept, h.claudeLedger),
        refuse: /identity changed/,
      },
      "replaced by a byte-identical copy": {
        apply: () => {
          renameSync(h.claudeLedger, kept);
          copyFileSync(kept, h.claudeLedger);
        },
        undo: () => {
          rmSync(h.claudeLedger);
          renameSync(kept, h.claudeLedger);
        },
        refuse: /identity changed/,
      },
      "unreadable (mode 000)": {
        apply: () => chmodSync(h.claudeLedger, 0o000),
        readable: false,
        undo: () => chmodSync(h.claudeLedger, originalMode),
        refuse: /cannot be read as a database/,
      },
      "not a database": {
        apply: () => writeFileSync(h.claudeLedger, Buffer.alloc(original.length, 0x5a)),
        undo: restore,
        refuse: /cannot be read as a database/,
      },
      "emptied in place": {
        apply: () => writeFileSync(h.claudeLedger, ""),
        undo: restore,
        refuse: /structure is not this route's ledger/,
      },
    };
    const findings = [];
    for (const [name, c] of Object.entries(cases)) {
      const tag = `R3 existing ledger / ${name}`;
      const before = { applied: h.applied().length, outbound: h.outbound().length, requests: h.model.requests.length };
      c.apply();
      const mutated = fingerprint(c.readable !== false);
      const r = await probe(h, t, tag, "recorded", { qRoute: true });
      const after = fingerprint(c.readable !== false);
      c.undo();
      assert.equal(physical(h.claudeLedger), h.claudeBefore.identity, tag + ": the original ledger is back in place");
      assert.ok(readFileSync(h.claudeLedger).equals(original), tag + ": the original ledger's bytes are back");
      assert.equal(r.outcome.type, "refused", tag + ": expected the refusal, got " + JSON.stringify(r.outcome) + (r.stalled ? "\n" + r.stalled : ""));
      assert.match(r.outcome.error, c.refuse, tag + ": the refusal's reason");
      assert.equal(r.lock, false, tag + ": the lock was left behind");
      assert.deepEqual([r.applied, r.requests, r.sent], [[], 0, []], tag + ": something was served");
      assert.deepEqual([after], [mutated], tag + ": the bad file was written or initialised");
      assert.equal(h.applied().length, before.applied, tag + ": a terminal send happened");
      await carriedIntact(h);
      findings.push(
        `${name}: refused "${r.outcome.error}"; process ${r.exit}; lock left: ${r.lock}; file untouched (${mutated.size} bytes, ${mutated.identity === h.claudeBefore.identity ? "same inode" : "other inode"}); no project served, protected sources not re-run`,
      );
    }
    t.diagnostic(`R3, existing-ledger record, on the ${treeLabel} packaged fallback entry:\n  ` + findings.join("\n  "));
  },
);

// The staged record "candidate-created" (prepare recorded no ledger; the seal
// qualified the candidate's): the evidence qualifies the intact ledger — the
// same service as R2 — and every exception refuses before activatePlugin: a
// file without evidence, a replaced file, the evidence naming no file, the
// ledger gone with Core still recording it (the shape the coordinator kept as
// the q red example: the refusal precedes the selection check, so no answered
// source can be re-run), an emptied file.
test(
  `B (${treeLabel}) R3, prepare recorded no ledger and the seal qualified the candidate's: the evidence admits the intact ledger (the other route composes alone); a file without evidence, a replaced file, evidence naming no file, the ledger gone while Core records it, or an emptied file refuse the activation before activatePlugin — no lock, no write, nothing served`,
  { ...options, timeout: 600000 },
  async (t) => {
    const h = await harness();
    siteRestore(h, janitor(t));
    const original = readFileSync(h.claudeLedger);
    const kept = h.claudeLedger + ".kept";
    residual(h, h.claudeSelection(h.handoverBinding, other));
    const findings = [];
    {
      h.evidence(true);
      const start = await h.ledger(h.claudeLedger);
      const r = await probe(h, t, "fresh / qualified", "fresh", { qRoute: true });
      assert.equal(r.outcome.type, "activated", r.outcome.error + (r.stalled ? "\n" + r.stalled : ""));
      assert.equal(r.lock, false, "the lock was released");
      assert.deepEqual([r.old, r.q, r.qOrdinary, r.requests], [false, true, false, 1], "the qualified ledger did not serve as R2 does");
      // Since 33b1a4c (composeManagedClaudeRouting) a retained route keeps the
      // target's anchor fence: one owner notice, the anchor chat not served.
      // Before it, the composed branch carried no fence for the target.
      assert.deepEqual(r.notices, anchorFenceBesideRoute ? ["claude_handover_without_route"] : [], "the suspension notices beside the retained route");
      if (anchorFenceBesideRoute) assert.equal(r.anchor, false, "the target's anchor chat was served beside the retained route");
      assert.ok(onlyAdded(changedTables(start, await h.ledger(h.claudeLedger))), "a row was removed or changed");
      await carriedIntact(h);
      findings.push(
        `intact ledger with the seal evidence: activated; the other route composed alone (1 Claude turn, reply ${JSON.stringify(r.replies)}), the target's route not composed; om_s1/om_u1/om_qc1 not served; rows only added; the target's fresh sources: anchor chat ${r.anchor ? "ORDINARY" : "fenced"} (notices ${JSON.stringify(r.notices)}), other chat ${r.otherChat ? "ordinary" : "fenced"}`,
      );
    }
    // The qualified run adds its own rows; the cases after it start from the
    // ledger as that run left it, and must give it back unchanged.
    const afterQualified = readFileSync(h.claudeLedger);
    const cases = {
      "file without evidence": { apply: () => h.evidence(false), undo: () => h.evidence(true), refuse: /lacks qualified evidence/ },
      "replaced by a byte-identical copy": {
        apply: () => {
          renameSync(h.claudeLedger, kept);
          copyFileSync(kept, h.claudeLedger);
        },
        undo: () => {
          rmSync(h.claudeLedger);
          renameSync(kept, h.claudeLedger);
        },
        refuse: /lacks qualified evidence/,
      },
      "evidence naming no file": { apply: () => renameSync(h.claudeLedger, kept), undo: () => renameSync(kept, h.claudeLedger), refuse: /evidence names no file/ },
      "ledger gone while Core records it": {
        apply: () => {
          h.evidence(false);
          renameSync(h.claudeLedger, kept);
        },
        undo: () => {
          renameSync(kept, h.claudeLedger);
          h.evidence(true);
        },
        refuse: /gone while Core still records it/,
      },
      "emptied in place": { apply: () => writeFileSync(h.claudeLedger, ""), undo: () => writeFileSync(h.claudeLedger, afterQualified), refuse: /structure is not this route's ledger/ },
    };
    for (const [name, c] of Object.entries(cases)) {
      const tag = `R3 candidate-created / ${name}`;
      c.apply();
      const mutated = existsSync(h.claudeLedger) ? { size: statSync(h.claudeLedger).size, sha: digest(readFileSync(h.claudeLedger)) } : null;
      const r = await probe(h, t, tag, "fresh", { qRoute: true });
      const untouched = existsSync(h.claudeLedger) ? { size: statSync(h.claudeLedger).size, sha: digest(readFileSync(h.claudeLedger)) } : null;
      c.undo();
      assert.equal(physical(h.claudeLedger), h.claudeBefore.identity, tag + ": the original ledger is back in place");
      assert.ok(readFileSync(h.claudeLedger).equals(afterQualified), tag + ": the ledger's bytes are back as the qualified run left them");
      assert.equal(r.outcome.type, "refused", tag + ": expected the refusal, got " + JSON.stringify(r.outcome));
      assert.match(r.outcome.error, c.refuse, tag + ": the refusal's reason");
      assert.equal(r.lock, false, tag + ": the lock was left behind");
      assert.deepEqual([r.applied, r.requests, r.sent], [[], 0, []], tag + ": something was served");
      if (mutated) assert.deepEqual(untouched, { size: mutated.size, sha: mutated.sha }, tag + ": the bad file was changed by the refused run");
      await carriedIntact(h);
      findings.push(`${name}: refused "${r.outcome.error}"; process ${r.exit}; lock left: ${r.lock}; file untouched; no project served, protected sources not re-run`);
    }
    t.diagnostic(`R3, candidate-created record, on the ${treeLabel} packaged fallback entry:\n  ` + findings.join("\n  "));
  },
);

// C: the ordinary dist of a revision — built by scripts/build.mjs (the real
// bundles: the real Lark SDK, the real assertHost) — under the REAL installed
// Orca loader (plugin-host-entry.js in Orca Helper, Electron's Node 24), in a
// lab HOME copied from the fixture site. The ledger at the path keeps the
// original inode (a hard link), so Core's fixed identity holds in the lab. No
// ingress exists under the loader (the supervisor answers secrets.get and
// statusBar.update only, the plugin's CLI is the fixture's, and the network is
// denied but loopback), so what is measured is the activation itself: the
// worker reaches ready or dies with a fatal error, what the panel shows,
// whether the lock is taken and released, and what the run left at the path.
// Run with R280_ORDINARY_DISTS=<dir>[,<dir>…] naming built dists; skipped
// otherwise. The paired fallback entry under the real loader is the next
// test (R280_PAIRED_ENTRY=1). Every TCP endpoint a worker held is sampled
// from outside the sandbox: loopback only (the profile's outbound allowance
// is the `remote ip` form; the `local ip` form on `network*` let an external
// connect through when first written).
const loopbackOnly = (peers) =>
  peers.every((peer) =>
    peer
      .split("->")
      .every((side) => ["127.0.0.1", "::1", "*", "::", ""].includes(side.split(" ")[0].replace(/:\d+$/, "").replace(/^\[|\]$/g, ""))),
  );
test(
  "C: the ordinary dist under the real installed loader — a residual selection and the ledger at the fixed path intact, emptied, unreadable, not a database or missing: the activation's outcome, the panel, the lock and the file are recorded per dist",
  { ...options, timeout: 1500000, skip: !process.env.R280_ORDINARY_DISTS },
  async (t) => {
    const dists = process.env.R280_ORDINARY_DISTS.split(",").filter(Boolean);
    const h = await harness();
    siteRestore(h, janitor(t));
    const cli = join(h.stage, "host", "bin", "orca");
    const original = readFileSync(h.claudeLedger);
    const originalMode = statSync(h.claudeLedger).mode % 0o1000;
    const restore = () => {
      chmodSync(h.claudeLedger, 0o600);
      writeFileSync(h.claudeLedger, original);
      chmodSync(h.claudeLedger, originalMode);
    };
    janitor(t).undo.push(restore);
    const processes = () =>
      execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], { encoding: "utf8" })
        .split("\n")
        .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
        .filter(Boolean);
    // The test's own ancestors are not the lab's: the shell that runs this
    // file may name the dist path in its own command line.
    const ancestors = (rows) => {
      const ppid = new Map(rows.map((m) => [Number(m[1]), Number(m[2])]));
      const found = new Set();
      for (let p = process.pid; ppid.has(p) && !found.has(p); p = ppid.get(p)) found.add(p);
      return found;
    };
    // What is left of the lab's processes once they had time to go: a
    // short-lived helper (the Claude CLI's cwd probe) is gone within seconds.
    const leftover = async (needle) => {
      let left;
      for (let i = 0; i < 12; i++) {
        const rows = processes();
        const own = ancestors(rows);
        left = rows.filter((m) => m[3].includes(needle) && !own.has(Number(m[1]))).map((m) => m[3].slice(-60));
        if (!left.length) return left;
        await sleep(500);
      }
      return left;
    };
    const both = h.claudeSelection(h.handoverBinding, other);
    const cases = [
      ["intact ledger", both, null],
      ["emptied in place (same file, zero bytes)", both, (file) => writeFileSync(file, "")],
      ["unreadable (mode 000, same file)", both, (file) => chmodSync(file, 0o000)],
      ["not a database (same file, garbage bytes)", both, (file) => writeFileSync(file, Buffer.alloc(8192, 0x5a))],
      ["missing (moved aside)", both, () => {}],
      ["emptied in place, no selection file", null, (file) => writeFileSync(file, "")],
      ["intact ledger, no selection file (route suspended on the record)", null, null],
    ];
    const rows = [];
    let lab = 0;
    for (const spec of dists) {
      // "<dir>::product" asserts the product's G2 fix under the loader;
      // "<dir>::release" asserts the release line's ordinary dist as it stands
      // (the gap measured); a bare "<dir>" only records.
      const [dist, expect] = spec.split("::");
      assert.ok(existsSync(join(dist, "main.mjs")), "an ordinary dist: " + dist);
      assert.ok(existsSync(join(dist, "context-worker.mjs")) && existsSync(join(dist, "managed-claude-routing.mjs")), "the dist's sidecars");
      const label = dist.replaceAll("/", "%").match(/%([^%]+)$/)?.[1] ?? dist;
      for (const [name, selection, damage] of cases) {
        const home = join(h.base, `lab-${++lab}`, "home");
        mkdirSync(join(h.base, `lab-${lab}`), { recursive: true, mode: 0o700 });
        cpSync(h.home, home, { recursive: true });
        const stateDir = join(home, ".local", "share", "cingcing");
        const ledger = join(stateDir, "managed-claude.sqlite");
        const lock = join(stateDir, "worker.lock");
        // The lab's ledger is the original file itself (a hard link): the
        // identity Core fixed holds in the lab.
        rmSync(ledger);
        linkSync(h.claudeLedger, ledger);
        if (selection) writeFileSync(join(stateDir, "claude-routing.json"), JSON.stringify(selection), { mode: 0o600 });
        if (name.startsWith("missing")) rmSync(ledger);
        else if (damage) damage(ledger);
        const readable = !name.startsWith("unreadable");
        const fingerprint = () => ({
          identity: existsSync(ledger) ? physical(ledger) : "absent",
          size: existsSync(ledger) ? statSync(ledger).size : null,
          mode: existsSync(ledger) ? statSync(ledger).mode % 0o1000 : null,
          // mtime also covers a file nobody can read back (mode 000).
          mtime: existsSync(ledger) ? Math.round(statSync(ledger).mtimeMs) : null,
          ...(readable && existsSync(ledger) ? { sha: digest(readFileSync(ledger)) } : {}),
        });
        const carriedNow = () => carried(JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")));
        const before = {
          fingerprint: fingerprint(),
          bytes: readable && existsSync(ledger) ? readFileSync(ledger) : null,
          carried: carriedNow(),
          cli: lines(join(h.stage, "cli-calls.jsonl")).length,
          applied: h.applied().length,
          requests: h.model.requests.length,
        };
        const worker = await startLabWorker({ pluginRoot: dist, home, dir: join(h.base, `lab-${lab}`), env: { ORCA_CLI_COMMAND: cli } });
        const row = { dist: label, case: name, pid: worker.pid, before: before.fingerprint, ready: worker.outcome.ready, error: worker.outcome.error ?? null };
        if (worker.outcome.ready) {
          const snapshot = await worker.settled();
          row.startup = snapshot?.result?.worker?.startup ?? null;
          row.panel = snapshot?.result?.ownerPilotClaudeRouting ?? null;
          row.projects = (snapshot?.result?.projects ?? []).map((p) => [p.id, p.status, p.connectionStatus, p.componentHealth?.transport?.state ?? null]);
          row.lock = existsSync(lock) ? readFileSync(lock, "utf8") : null;
          row.contexts = processes().filter((m) => Number(m[2]) === worker.pid && /context-worker\.mjs/.test(m[3])).length;
        }
        row.exit = await worker.stop();
        row.peers = worker.peers();
        row.lockAfter = existsSync(lock);
        row.left = await leftover(dist);
        row.after = fingerprint();
        const afterBytes = readable && existsSync(ledger) ? readFileSync(ledger) : null;
        row.pages = afterBytes && before.bytes && !afterBytes.equals(before.bytes) ? changedPages(before.bytes, afterBytes) : [];
        // A written ledger's bytes before and after are kept for an offline diff of what changed.
        if (row.pages.length && process.env.R280_KEPT_DIR) {
          mkdirSync(process.env.R280_KEPT_DIR, { recursive: true });
          row.kept = join(process.env.R280_KEPT_DIR, `${label}--${name.replace(/[^\w]+/g, "-")}`);
          writeFileSync(row.kept + "-before.sqlite", before.bytes);
          writeFileSync(row.kept + "-after.sqlite", afterBytes);
        }
        row.carriedIntact = JSON.stringify(carriedNow()) === JSON.stringify(before.carried);
        row.cli = lines(join(h.stage, "cli-calls.jsonl")).length - before.cli;
        row.applied = h.applied().length - before.applied;
        row.requests = h.model.requests.length - before.requests;
        row.asked = [...new Set(worker.asked.map((m) => m.split(" ")[0]))];
        row.log = worker.output().split("\n").filter((l) => /Cingcing|rror/.test(l)).map((l) => l.replace(/^.*\[Cingcing\]/, "[Cingcing]").slice(0, 300)).slice(0, 8);
        rows.push(row);
        t.diagnostic(`C / ${label} / ${name}: ${JSON.stringify({ ...row, log: undefined })}`);
        const tag = `C / ${label} / ${name}`;
        const damaged = ["emptied in place (same file, zero bytes)", "unreadable (mode 000, same file)", "not a database (same file, garbage bytes)"].includes(name);
        const untouched = JSON.stringify(row.after) === JSON.stringify(row.before) && row.pages.length === 0;
        assert.ok(loopbackOnly(row.peers), tag + ": a TCP endpoint beyond loopback " + JSON.stringify(row.peers));
        if (expect === "product") {
          // The product's G2 fix under the real loader: the site comes up
          // whatever stands at the path; the bad file is neither written nor
          // initialised; only the route is suspended, with its typed code.
          assert.equal(row.ready, true, tag + ": not ready — " + row.error);
          assert.equal(row.startup, "complete", tag + ": startup");
          assert.equal(row.lock, String(row.pid), tag + ": the lock names the loaded Main");
          assert.equal(row.contexts, 1, tag + ": the dist's Context child");
          assert.equal(row.exit.code, 0, tag + ": exit " + JSON.stringify(row.exit));
          assert.equal(row.lockAfter, false, tag + ": the lock was released");
          assert.deepEqual(row.left, [], tag + ": processes left " + JSON.stringify(row.left));
          assert.equal(row.carriedIntact, true, tag + ": Core's Claude records changed");
          assert.deepEqual([row.cli, row.applied, row.requests], [0, 0, 0], tag + ": something was called, sent or run");
          if (damaged) {
            assert.deepEqual(row.panel, { projectId: "p", status: "suspended", code: "claude_handover_ledger_damaged", fenced: true }, tag + ": the panel");
            assert.ok(untouched, tag + ": the bad file was written " + JSON.stringify([row.before, row.after, row.pages]));
          } else if (name.startsWith("missing")) {
            assert.equal(row.panel?.code, "claude_handover_ledger_replaced", tag + ": the panel " + JSON.stringify(row.panel));
            assert.equal(row.after.identity, "absent", tag + ": a ledger was created at the path");
          } else if (selection) {
            assert.equal(row.panel ?? null, null, tag + ": an intact ledger composes (no suspension on the panel): " + JSON.stringify(row.panel));
          } else {
            assert.equal(row.panel?.code, "claude_handover_without_route", tag + ": the panel " + JSON.stringify(row.panel));
            assert.ok(untouched, tag + ": the bad file was written");
          }
        } else if (expect === "release") {
          // The release line's ordinary dist as it stands: a damaged ledger
          // still fails the whole site or is adopted — the product gap the
          // fallback entry refuses before, and the product fix closes.
          assert.equal(row.lockAfter, false, tag + ": the lock was left behind");
          assert.deepEqual(row.left, [], tag + ": processes left " + JSON.stringify(row.left));
          assert.deepEqual([row.cli, row.applied, row.requests], [0, 0, 0], tag + ": something was called, sent or run");
          if (damaged && selection) {
            if (name.startsWith("emptied")) {
              assert.equal(row.ready, true, tag + ": " + row.error);
              assert.equal(row.panel ?? null, null, tag + ": the emptied ledger was not adopted: " + JSON.stringify(row.panel));
              assert.ok(row.after.size > 0, tag + ": the emptied ledger was not initialised");
            } else {
              assert.equal(row.ready, false, tag + ": the site came up over a " + name);
              assert.match(row.error, name.startsWith("unreadable") ? /unable to open database file/ : /file is not a database/);
              assert.ok(untouched, tag + ": the bad file was written " + JSON.stringify([row.before, row.after, row.pages]));
            }
          } else {
            assert.equal(row.ready, true, tag + ": " + row.error);
            assert.equal(row.startup, "complete", tag + ": startup");
            assert.equal(row.panel?.code, name.startsWith("missing") ? "claude_handover_ledger_replaced" : selection ? undefined : "claude_handover_without_route", tag + ": the panel " + JSON.stringify(row.panel));
            // A missing ledger is suspended on the record by its own code (the baseline's identity check); only a present one composes.
            if (selection && !name.startsWith("missing")) assert.equal(row.panel ?? null, null, tag + ": the panel " + JSON.stringify(row.panel));
            // The suspended route's residual reader is read-only over a Core-fixed ledger: nothing of the activation reaches the file.
            if (name.startsWith("intact") && !selection) assert.ok(untouched, tag + ": the ledger was written " + JSON.stringify([row.before, row.after, row.pages]));
          }
        }
        restore();
        // Unlink the lab's name before the next case: the hard link must not
        // let a later damage reach the original.
        rmSync(ledger, { force: true });
      }
    }
    const path = (r) =>
      r.after.identity === "absent"
        ? "absent"
        : r.after.sha === undefined
          ? `${r.after.size} bytes, mode ${r.after.mode.toString(8)}, mtime ${r.after.mtime === r.before.mtime ? "unchanged" : "CHANGED"}`
          : `${r.after.size} bytes${r.after.size !== r.before.size ? ` (was ${r.before.size})` : ""}, ${r.after.sha === r.before.sha ? "bytes unchanged" : "bytes CHANGED (pages " + JSON.stringify(r.pages) + ")"}`;
    t.diagnostic(
      "C under the real installed loader:\n" +
        rows
          .map(
            (r) =>
              `  ${r.dist} / ${r.case}: ${
                r.ready
                  ? `ready (startup ${r.startup}; lock ${r.lock === String(r.pid) ? "taken by the loaded Main" : r.lock === null ? "NOT taken" : "names " + r.lock}, released ${r.lockAfter === false}; contexts ${r.contexts}; exit ${JSON.stringify(r.exit)})`
                  : `NOT ready (${r.error.split("\n")[0]}; exit ${JSON.stringify(r.exit)}; lock left ${r.lockAfter})`
              }; panel ${JSON.stringify(r.panel)}; path ${path(r)}; Core's Claude records ${r.carriedIntact ? "unchanged" : "CHANGED"}; CLI calls ${r.cli}; terminal sends ${r.applied}; model requests ${r.requests}; processes left ${r.left.length}; TCP endpoints ${r.peers.length}${loopbackOnly(r.peers) ? " (loopback only)" : " (BEYOND LOOPBACK)"}`,
          )
          .join("\n") +
        "\n  logs:\n" +
        rows.map((r) => `    ${r.dist} / ${r.case}: ${JSON.stringify(r.log)}`).join("\n"),
    );
  },
);

// C, the paired entry: the release tool's own bundle (bundle-owner-pair.mjs,
// nothing stood in — the real site module with its assertHost over the
// installed host, the real Lark SDK) loaded by the real installed loader over
// the harness's site itself: the staged record names the site's identities, and
// a copy would have others. The record is the one layer B bakes, plus what a
// prepare on this host carries for assertHost: the spawning process as the
// host, the installed loader's hash and the 1.4.280 host generation (a tree
// whose site module pins no such generation can only refuse on the host pin —
// that refusal is what is asserted there). No Feishu ingress reaches a worker
// here (no credentials, loopback only; the sandbox's one exec out is /bin/ps,
// which assertHost runs — a sandboxed process cannot exec the setuid binary):
// measured is the loader's surface —
// ready or fatal — of each refusal and activation, the panel, the ledger's
// bytes, the lock and Core's records. Run with R280_PAIRED_ENTRY=1.
test(
  "C: the paired fallback entry (the release tool's own bundle, nothing stood in) under the real installed loader — a damaged or missing ledger refuses before any writer (fatal to the loader), an intact one activates suspended with its bytes unchanged, again over the established fallback",
  { ...options, timeout: 900000, skip: !process.env.R280_PAIRED_ENTRY },
  async (t) => {
    const h = await harness();
    const j = janitor(t);
    siteRestore(h, j);
    const siteModule = await import(new URL("../scripts/release/owner-pilot-site.mjs", import.meta.url).href);
    const { bundleOwnerPair } = await import(new URL("../scripts/release/bundle-owner-pair.mjs", import.meta.url).href);
    const asarSha = sha(readFileSync(siteModule.hostArchive));
    const loaderSha = sha(readFileSync(siteModule.loader));
    const hostGeneration = siteModule.ordinary280HostHash === asarSha;
    const realFallback = join(h.stage, "rollback-real");
    const spec = {
      ...h.specs.recorded,
      fallback: realFallback,
      ...(hostGeneration ? { hostProcess: siteModule.originalProcess(process.pid), loaderHash: loaderSha, ordinaryR13: true } : {}),
    };
    await bundleOwnerPair(root, spec);
    // The pair tool wrote the candidate bundle at the site's candidate path,
    // where the harness already retired the original (renamed, its identity
    // recorded): the entry requires that path absent again, so the fresh
    // candidate bundle — never loaded here — moves out of the site.
    const pairCandidate = join(h.base, "pair-candidate-bundle");
    renameSync(spec.candidate, pairCandidate);
    j.undo.push(() => rmSync(pairCandidate, { recursive: true, force: true }));
    for (const entryPoint of ["src/managed-claude-routing.mjs", "src/context-worker.mjs"])
      await build({ ...sidecar, entryPoints: [entryPoint], outfile: join(realFallback, entryPoint.split("/").pop()) });
    copyFileSync(join(root, "src", "cli.mjs"), join(realFallback, "cli.mjs"));
    const bundle = readdirSync(realFallback).sort().map((name) => `${name} ${sha(readFileSync(join(realFallback, name))).slice(0, 12)}`);
    // The retired original root, judged by the site module's own function in
    // the test process (plain node) — the worker judges it under Electron.
    let retired;
    try {
      siteModule.retiredPluginRoot(spec.oldRoot, spec.retiredRoot, spec.oldRootId, spec.cliHash);
      retired = "ok";
    } catch (error) {
      retired = "REFUSED: " + error.message;
    }
    t.diagnostic(
      `C, paired / the bundle: ${JSON.stringify({ hostGeneration280: hostGeneration, asar: asarSha.slice(0, 12), loader: loaderSha.slice(0, 12), host: process.pid, fallback: realFallback, files: bundle })}; the retired root in the test process: ${retired}; oldRoot ${spec.oldRoot} exists ${existsSync(spec.oldRoot)} ${existsSync(spec.oldRoot) ? JSON.stringify(readdirSync(spec.oldRoot)) : ""}; retiredRoot exists ${existsSync(spec.retiredRoot)}`,
    );
    const cli = join(h.stage, "host", "bin", "orca");
    const original = readFileSync(h.claudeLedger);
    const originalMode = statSync(h.claudeLedger).mode % 0o1000;
    const aside = h.claudeLedger + ".aside";
    const restore = () => {
      // A moved-aside ledger comes back as the same file: Core's fixed
      // identity must hold for the cases after it.
      if (existsSync(aside)) {
        rmSync(h.claudeLedger, { force: true });
        renameSync(aside, h.claudeLedger);
      }
      if (existsSync(h.claudeLedger)) chmodSync(h.claudeLedger, 0o600);
      writeFileSync(h.claudeLedger, original);
      chmodSync(h.claudeLedger, originalMode);
    };
    j.undo.push(restore);
    j.undo.push(() => rmSync(aside, { force: true }));
    const established = join(h.stage, "fallback-established.json");
    const lock = join(h.stateDir, "worker.lock");
    const processes = () =>
      execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], { encoding: "utf8" })
        .split("\n")
        .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
        .filter(Boolean);
    const targetOnly = h.claudeSelection(h.handoverBinding);
    const bothSelection = h.claudeSelection(h.handoverBinding, other);
    // The test's own ancestors are not the lab's (as above).
    const ancestors = (rows) => {
      const ppid = new Map(rows.map((m) => [Number(m[1]), Number(m[2])]));
      const found = new Set();
      for (let p = process.pid; ppid.has(p) && !found.has(p); p = ppid.get(p)) found.add(p);
      return found;
    };
    const leftover = async (needle) => {
      let left;
      for (let i = 0; i < 12; i++) {
        const rows = processes();
        const own = ancestors(rows);
        left = rows.filter((m) => m[3].includes(needle) && !own.has(Number(m[1]))).map((m) => m[3].slice(-60));
        if (!left.length) return left;
        await sleep(500);
      }
      return left;
    };
    const cases = [
      ["emptied in place", targetOnly, (file) => writeFileSync(file, ""), /Fallback Claude ledger structure is not this route's ledger/],
      ["unreadable (mode 000)", targetOnly, (file) => chmodSync(file, 0o000), /Fallback Claude ledger cannot be read as a database/],
      ["not a database (8 KiB of 0x5a)", targetOnly, (file) => writeFileSync(file, Buffer.alloc(8192, 0x5a)), /Fallback Claude ledger cannot be read as a database/],
      ["missing (moved aside)", targetOnly, null, /Fallback Claude ledger identity changed/],
      ["intact, the selection file names the target only", targetOnly, undefined, null],
      ["intact, no selection file (activated again over the established fallback)", null, undefined, null],
      ["intact, the selection file names both projects", bothSelection, undefined, null],
    ];
    const rows = [];
    for (const [name, selection, damage, refusal] of cases) {
      restore();
      residual(h, selection);
      if (damage === null) renameSync(h.claudeLedger, aside);
      else if (damage) damage(h.claudeLedger);
      const readable = !name.startsWith("unreadable");
      const fingerprint = () => ({
        identity: existsSync(h.claudeLedger) ? physical(h.claudeLedger) : "absent",
        size: existsSync(h.claudeLedger) ? statSync(h.claudeLedger).size : null,
        mode: existsSync(h.claudeLedger) ? statSync(h.claudeLedger).mode % 0o1000 : null,
        mtime: existsSync(h.claudeLedger) ? Math.round(statSync(h.claudeLedger).mtimeMs) : null,
        ...(readable && existsSync(h.claudeLedger) ? { sha: digest(readFileSync(h.claudeLedger)) } : {}),
      });
      const carriedNow = () => carried(JSON.parse(readFileSync(h.stateFile, "utf8")));
      const before = {
        fingerprint: fingerprint(),
        bytes: readable && existsSync(h.claudeLedger) ? readFileSync(h.claudeLedger) : null,
        carried: carriedNow(),
        established: existsSync(established),
        cli: lines(join(h.stage, "cli-calls.jsonl")).length,
        applied: h.applied().length,
        requests: h.model.requests.length,
      };
      const oldRootNow = () => (lstatSync(spec.oldRoot, { throwIfNoEntry: false }) ? JSON.stringify(readdirSync(spec.oldRoot)) : "absent");
      const oldRootBefore = oldRootNow();
      const worker = await startLabWorker({ pluginRoot: realFallback, home: h.home, dir: join(h.base, "lab-pair"), env: { ORCA_CLI_COMMAND: cli } });
      if (process.env.R280_PAIRED_VERBOSE && oldRootBefore !== "absent") t.diagnostic(`C, paired / the original root before the worker: ${oldRootBefore}`);
      const row = {
        case: name,
        pid: worker.pid,
        before: before.fingerprint,
        ready: worker.outcome.ready,
        error: worker.outcome.error?.split("\n")[0] ?? null,
        asked: [...new Set(worker.asked.map((m) => m.split(" ")[0]))],
      };
      if (worker.outcome.ready) {
        const snapshot = await worker.settled();
        row.startup = snapshot?.result?.worker?.startup ?? null;
        row.panel = snapshot?.result?.ownerPilotClaudeRouting ?? null;
        row.lock = existsSync(lock) ? readFileSync(lock, "utf8") : null;
        row.contexts = processes().filter((m) => Number(m[2]) === worker.pid && /context-worker\.mjs/.test(m[3])).length;
      }
      row.exit = await worker.stop();
      row.peers = worker.peers();
      row.lockAfter = existsSync(lock);
      row.left = await leftover(realFallback);
      row.after = fingerprint();
      const afterBytes = readable && existsSync(h.claudeLedger) ? readFileSync(h.claudeLedger) : null;
      row.pages = afterBytes && before.bytes && !afterBytes.equals(before.bytes) ? changedPages(before.bytes, afterBytes) : [];
      row.carriedIntact = JSON.stringify(carriedNow()) === JSON.stringify(before.carried);
      row.establishedAfter = existsSync(established);
      row.cli = lines(join(h.stage, "cli-calls.jsonl")).length - before.cli;
      row.applied = h.applied().length - before.applied;
      row.requests = h.model.requests.length - before.requests;
      row.log = worker.output().split("\n").filter((l) => /Cingcing|rror|Fallback/.test(l)).map((l) => l.replace(/^.*\[Cingcing\]/, "[Cingcing]").slice(0, 240)).slice(0, 6);
      rows.push(row);
      const tag = `C, paired / ${name}`;
      t.diagnostic(`${tag}: ${JSON.stringify({ ...row, log: undefined })}`);
      if (!row.ready && process.env.R280_PAIRED_VERBOSE)
        t.diagnostic(
          `${tag} / the worker's fatal and output tail: ${JSON.stringify(worker.events)} ${worker.output().slice(-1800)}\n    the original root after the worker: ${oldRootNow()}; the stage: ${JSON.stringify(readdirSync(h.stage))}; oldRoot in the spec ${JSON.stringify(spec.oldRoot)}`,
        );
      const untouched = JSON.stringify(row.after) === JSON.stringify(row.before) && row.pages.length === 0;
      assert.ok(loopbackOnly(row.peers), tag + ": a TCP endpoint beyond loopback " + JSON.stringify(row.peers));
      assert.deepEqual(row.left, [], tag + ": processes left " + JSON.stringify(row.left));
      assert.equal(row.lockAfter, false, tag + ": the lock was left behind");
      assert.equal(row.carriedIntact, true, tag + ": Core's Claude records changed");
      assert.deepEqual([row.cli, row.applied, row.requests], [0, 0, 0], tag + ": something was called, sent or run");
      if (!hostGeneration) {
        assert.equal(row.ready, false, tag + ": the site module pins no host generation for this host, yet the entry activated");
        assert.match(row.error ?? "", /Orca host\/build changed since staging/);
      } else if (refusal) {
        // The refusal is the loader's fatal: the worker exits by itself with
        // code 1, before activatePlugin — no lock, no writer, the file as it stood.
        assert.equal(row.ready, false, tag + ": activated over a " + name);
        assert.match(row.error ?? "", refusal);
        assert.equal(row.exit.code, 1, tag + ": exit " + JSON.stringify(row.exit));
        assert.ok(untouched, tag + ": the file was written " + JSON.stringify([row.before, row.after, row.pages]));
        assert.equal(row.establishedAfter, before.established, tag + ": a refusal wrote the established marker");
      } else {
        assert.equal(row.ready, true, tag + ": " + row.error);
        assert.equal(row.startup, "complete", tag + ": startup");
        assert.equal(row.lock, String(row.pid), tag + ": the lock names the loaded Main");
        assert.equal(row.contexts, 1, tag + ": the Context child");
        assert.equal(row.exit.code, 0, tag + ": exit " + JSON.stringify(row.exit));
        assert.equal(row.establishedAfter, true, tag + ": the established marker");
        if (selection === bothSelection) {
          // The other project's route composes: its writer's open re-stamps page 1. Since 33b1a4c the
          // target's anchor fence is composed beside that route (layer B's R2 finding, now as R1);
          // before it, the target had no suspension on the panel.
          const panelBesideRoute = anchorFenceBesideRoute ? { projectId: "p", status: "suspended", code: "claude_handover_without_route", fenced: true } : null;
          assert.deepEqual(row.panel ?? null, panelBesideRoute, tag + ": the panel " + JSON.stringify(row.panel));
          assert.deepEqual(row.pages, [1], tag + ": pages " + JSON.stringify(row.pages));
        } else {
          assert.deepEqual(row.panel, { projectId: "p", status: "suspended", code: "claude_handover_without_route", fenced: true }, tag + ": the panel");
          assert.ok(untouched, tag + ": the ledger was written " + JSON.stringify([row.before, row.after, row.pages]));
        }
      }
      if (damage && name.startsWith("unreadable")) chmodSync(h.claudeLedger, 0o600);
    }
    const path = (r) =>
      r.after.identity === "absent"
        ? "absent"
        : `${r.after.size} bytes, ${r.after.sha === undefined ? "mode " + r.after.mode.toString(8) + ", mtime " + (r.after.mtime === r.before.mtime ? "unchanged" : "CHANGED") : r.after.sha === r.before.sha ? "bytes unchanged" : "bytes CHANGED (pages " + JSON.stringify(r.pages) + ")"}`;
    t.diagnostic(
      "C, paired entry under the real installed loader:\n" +
        rows
          .map(
            (r) =>
              `  ${r.case}: ${
                r.ready
                  ? `ready (startup ${r.startup}; lock ${r.lock === String(r.pid) ? "taken by the loaded Main" : r.lock === null ? "NOT taken" : "names " + r.lock}, released ${r.lockAfter === false}; contexts ${r.contexts}; exit ${JSON.stringify(r.exit)})`
                  : `NOT ready (${r.error}; exit ${JSON.stringify(r.exit)}; lock left ${r.lockAfter})`
              }; panel ${JSON.stringify(r.panel ?? null)}; path ${path(r)}; Core's Claude records ${r.carriedIntact ? "unchanged" : "CHANGED"}; established ${r.establishedAfter ? "present" : "absent"}; CLI calls ${r.cli}; terminal sends ${r.applied}; model requests ${r.requests}; processes left ${r.left.length}; TCP endpoints ${r.peers.length}${loopbackOnly(r.peers) ? " (loopback only)" : " (BEYOND LOOPBACK)"}; host asked ${JSON.stringify(r.asked)}`,
          )
          .join("\n") +
        "\n  logs:\n" +
        rows.map((r) => `    ${r.case}: ${JSON.stringify(r.log)}`).join("\n"),
    );
  },
);
