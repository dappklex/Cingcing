// Isolated rollback evidence for the formal paired fallback entry itself:
// scripts/release/owner-pilot-fallback.mjs bundled with bundleOwnerPair's exact
// options (scripts/release/bundle-owner-pair.mjs) and the site baked in, run in
// a child process whose HOME is the site's, over the exact code path the
// installed loader takes: activate(host) -> the entry's own guards -> the
// ledger evidence check -> activatePlugin(host, {claudeRouting}) with the scope
// the staged record attributes: this round's target dropped, the other routes
// prepare authorized kept, an empty remainder disabling the composition. The
// site is the first site's shape, produced by the real product code: the
// target's owner pilot formally closed and its private chat handed over to
// the Claude route (Core's records), a separate child process runs the product
// entry with the Claude route composed for the target through that handoff
// (the composition the paired candidate performs at activation), the real
// Claude Code 2.1.81 CLI answers the isolated loopback model, the real context
// worker creates Core's conversations.sqlite, Core fixes the Claude ledger the
// route created, and the child exits so its writer generation is genuinely
// retired. Feishu is a stand-in, the Orca CLI is a fixture over
// ORCA_CLI_COMMAND, nothing reaches a host, Feishu or a production site.
//
// What is stood in, and why (test/owner-pilot-v6-fallback.test.mjs does the
// same): the test process is not the Orca host, so owner-pilot-site.mjs's
// assertHost (host process, app.asar and loader hashes) and its loader path are
// replaced; no R8/R9/R10 lineage is claimed. The publisher's own records are
// mirrored under the conditions it asserts before writing them: prepare's
// claudeLedgerId / claudeRoutingSelection / projectId / activeProjects
// (stage-owner-pilot.mjs) and seal-rollback's unoverwritable
// claude-ledger-evidence.json. Every other guard of the entry is the real one,
// and the refusals below are produced by it.
//
// Layers kept apart on purpose: scripts/verify-claude-paired-rollback.mjs
// proves the installed loader's expected refusal (nothing touched);
// test/claude-paired-rollback.test.mjs proves the product entry in-process;
// this file proves the formal fallback entry as a process.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { createProject, Store } from "../src/core.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";
import { claudeLedgerFileId, claudeLedgerPhase } from "../src/managed-claude-ledger-identity.mjs";
import { ownerPilotApprovalId, ownerPilotChannelId } from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { trailingStatusTag } from "../src/status-tag.mjs";
import { ledgerSnapshot } from "./fixtures/sqlite-ledger-dump.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const driver = join(root, "test", "fixtures", "fallback-entry-driver.mjs");
// The release pair's own bundling (scripts/release/bundle-owner-pair.mjs) and
// the sidecars' (scripts/build.mjs), byte for byte.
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
// The installed site module is kept whole; only the host/build identity check
// and the loader path are stood in (see the header).
const standIns = () => ({
  name: "fixture-site-and-sdk",
  setup(b) {
    b.onResolve({ filter: /^\.\/owner-pilot-site\.mjs$/ }, () => ({
      path: "site",
      namespace: "fixture",
    }));
    b.onResolve({ filter: /^@larksuiteoapi\/node-sdk$/ }, () => ({
      path: "sdk",
      namespace: "fixture",
    }));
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
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = realpathSync(candidate);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const skip = claudeExecutable ? false : "Claude Code 2.1.81 is not installed";

const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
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
const selection = (proj, prof) => ({ projects: [proj], profile: prof });
// Feishu's authenticated creation time: a source without a valid time is
// fenced by a handoff binding for good (fencedReason "missing_time").
const privateEventFor = (messageId, text, { chat = "oc_dm", actor = "FAKE-OWNER" } = {}) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: actor } },
  message: {
    message_id: messageId,
    create_time: String(Date.now()),
    chat_id: chat,
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});
const otherEvent = (messageId) =>
  privateEventFor(messageId, "ordinary private request " + messageId, {
    chat: "oc_other",
    actor: "FAKE-OWNER-Q",
  });
const ordinaryEvent = (messageId) =>
  privateEventFor(messageId, "ordinary project request " + messageId, {
    chat: "oc_r",
    actor: "FAKE-OWNER-R",
  });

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
  existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const replyBody = (line) => {
  const text = JSON.parse(line.data.content).text;
  const tag = trailingStatusTag(text);
  return tag ? text.slice(0, text.length - tag.length).trim() : text;
};
const replacer = (k, v) => (typeof v === "bigint" ? v.toString() : v);
// Tables whose rows differ between two dumps of one ledger.
function changedTables(before, after) {
  const out = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = JSON.stringify(before.tables[name] ?? [], replacer),
      b = JSON.stringify(after.tables[name] ?? [], replacer);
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
    if (!before.subarray(p * 4096, (p + 1) * 4096).equals(after.subarray(p * 4096, (p + 1) * 4096)))
      pages.push(p + 1);
  return pages;
}

// One stopped two-ledger site for the whole file; every scenario below starts
// the same fallback entry on it, as a host would after each restart.
const cleanups = [];
let site;
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function harness() {
  if (site) return site;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "claude-paired-fallback-")));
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
    { id: "q", name: "Other", workspace: join(base, "workspace-q"), worktreeId: "wq", terminalHandle: "tq", appId: "FAKE-APP-Q", ownerId: "FAKE-OWNER-Q" },
    { id: "r", name: "Ordinary", workspace: join(base, "workspace-r"), worktreeId: "wr", terminalHandle: "tr", appId: "FAKE-APP-R", ownerId: "FAKE-OWNER-R" },
  ];
  const store = new Store(join(stateDir, "state.json"));
  await store.load();
  // The first site's shape before the switch: the target's owner pilot is
  // formally closed and the owner's private chat was handed over to the Claude
  // route — Core's record as the trusted writer appends it, with the derived
  // proof the selection carries (test/claude-r280-rollback-review.test.mjs
  // seeds the same shape). Only that composition lets Core fix the ledger the
  // route creates; without a handover the record stays unregistered and the
  // publisher's seal-rollback refuses ("not the file Core fixed").
  const pilotAnchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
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
    scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: target.ownerId,
    endpoint: { endpointId: "cli_fixture", appId: target.appId, brand: "feishu", ownerId: target.ownerId },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: projects[0].workspace,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "enr_1",
    sources: [{ sourceKey: "om_decision_1", eventId: "evt_1", inputDigest: "d".repeat(64), route: "managed", state: "admitted", code: "managed_admitted", dispatchId: "dsp_1" }],
  };
  const handoff = {
    version: 1,
    anchorDigest: handoverDigest(pilotAnchor),
    activationsDigest: handoverDigest([activation]),
  };
  const decidedAt = Date.now();
  await store.transact((s) => {
    for (const p of projects) {
      mkdirSync(p.workspace);
      const { workspace, ...rest } = p;
      s.projects.push(createProject({ ...rest, workspacePath: workspace, bootstrapStatus: "delivered", introductionEstablished: true }));
    }
  });
  // Written into the stopped site's state file before any process loads it:
  // Core admits a new activation only in its "activating" state inside a
  // transaction (validateManagedRuntimeRoutes), so a closed history is read,
  // not committed. Every later load validates the records as the product does.
  const stateFile = join(stateDir, "state.json");
  writeFileSync(
    stateFile,
    JSON.stringify({
      ...JSON.parse(readFileSync(stateFile, "utf8")),
      ownerPilotLedger: pilotAnchor,
      managedRuntimeRoutes: { version: 1, activations: [activation] },
      ownerPilotClaudeHandover: {
        version: 1,
        projectId: "p",
        handovers: [{ decidedAt, notBefore: decidedAt, anchorDigest: handoff.anchorDigest, activationsDigest: handoff.activationsDigest }],
      },
    }),
    { mode: 0o600 },
  );
  // The host's secret store and audit trail, as the fixture host serves them.
  writeFileSync(join(stage, "host-secrets.json"), JSON.stringify(Object.fromEntries(projects.flatMap((p) => [["app:" + p.id, "FAKE-APP-SECRET-" + p.id], ["token:" + p.id, "c".repeat(64)]]))));
  // Fixture Orca CLI: logged; the projects' owner terminals answer; all else refused.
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
    return {
      type: "text",
      text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none"),
    };
  });
  cleanups.push(() => model.close());
  // The child's environment: the site's HOME, the fixture CLI first, the real
  // Orca CLI (/Applications/Orca.app) is neither in PATH nor selected.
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
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => log.push(String(chunk)));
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
  const ledger = (path) => (existsSync(path) ? ledgerSnapshot(path) : null);
  // Core's durable records in state.json, as plain JSON, read-only.
  const state = async () => {
    const s = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    return {
      worker: s.worker && { lifecycle: s.worker.lifecycle, startup: s.worker.startup, status: s.worker.status },
      projects: s.projects.map((p) => [p.id, p.status, p.connectionStatus, p.ownerId, p.appId, p.terminalHandle]),
      messages: (s.messages ?? []).map((m) => [m.id, m.direction, m.source?.messageId, m.status]),
      deliveries: (s.deliveries ?? []).map((d) => [d.id, d.projectId, d.status, d.source?.messageId]),
      events: (s.events ?? []).map((e) => [e.id, e.source?.messageId]),
      decisions: (s.decisions ?? []).map((d) => [d.id, d.status]),
    };
  };

  // A: the candidate generation. A separate process runs the product entry with
  // the Claude route composed for the target, exactly the composition the paired
  // candidate performs at activation; the real context worker opens Core's
  // ledger. The first reply is delivered, the second send's outcome is unknown
  // (uncertain), the other project is ordinary. The process then exits.
  const c = launch(join(root, "src", "main.mjs"), "candidate");
  const candidateSelection = selection({ ...target, handoff }, profile(claudeExecutable, model.endpoint));
  await c.request("activate", { options: { claudeRouting: candidateSelection } }, "candidate activated");
  await c.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
  await c.wait((m) => m.type === "connected" && m.appId === "FAKE-APP-Q", "other connection");
  const context = await c.request("context", { projectIds: ["p", "q"] });
  assert.equal(context.status, "ready");
  assert.ok(context.contextPid > 0, "the real context worker's pid");
  assert.equal(existsSync(core), true, "Core's ledger is created by the real worker");
  assert.equal((await c.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.") })).status, "received");
  await eventually(() => outbound().some((o) => replyBody(o) === "stored WORD-rb1"), "the first receipt", 90000);
  await c.request("fail-next-sends", { n: 3 });
  assert.equal((await c.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb2", "Return the remembered word") })).status, "received");
  await eventually(async () => (await ledger(claudeLedger))?.tables.managed_deliveries?.some((d) => d.state === "uncertain"), "the uncertain delivery", 90000);
  assert.equal((await c.request("emit", { appId: "FAKE-APP-Q", event: otherEvent("om_q1") })).status, "received");
  await eventually(() => applied().length === 1, "the other project's ordinary send", 30000);
  await c.request("deactivate", {}, "candidate stopped");
  await c.exited;
  await eventually(async () => {
    const launches = (await ledger(claudeLedger))?.tables.managed_launches ?? [];
    return launches.length > 0 && launches.every((l) => l.state === "stopped");
  }, "the candidate's launches stopped by its own close");
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
  assert.equal(existsSync(core + "-wal"), false, "Core's ledger is checkpointed by the closed worker");
  // The settled journal of the stopped site (the ordinary entry writes none;
  // the formal v6 site carries it), then the identities the entry will check.
  const journal = join(stateDir, "credential-intents.json");
  const writeJournal = (keys) => writeFileSync(journal, JSON.stringify({ version: 1, keys }));
  writeJournal({});
  // The Claude scope prepare records (stage-owner-pilot.mjs): no Claude ledger
  // existed before this release (recorded explicitly, so the ledger the
  // candidate creates can qualify only through seal-rollback's receipt), the
  // trusted selection file authorized both projects' routes (the other
  // project's independent route is one this release staged), and the target.
  const spec = {
    stage, home, hostPid: process.pid, runtimeId: "fixture-claude-paired-fallback", initialSchema: 6,
    stateDir, stateDirId: identity(stateDir, true), sqliteId: identity(core),
    candidate, candidateId: identity(candidate, true), retiredCandidate, fallback,
    oldRoot, oldRootId: identity(oldRoot, true), retiredRoot,
    oldWorker: context.pid, oldContext: context.contextPid, hostProfile,
    cliHash: sha(readFileSync(join(root, "src", "cli.mjs"))),
    claudeLedgerId: null, claudeRoutingSelection: ["p", "q"], projectId: "p", activeProjects: ["p", "q", "r"],
  };
  // The pair, bundled exactly as the publisher does, with the site baked in.
  const define = { __CINGCING_OWNER_SITE__: JSON.stringify(spec) };
  await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-entry.mjs"], outfile: join(candidate, "main.mjs"), define, plugins: [standIns()] });
  await build({ ...pair, entryPoints: ["scripts/release/owner-pilot-fallback.mjs"], outfile: join(fallback, "main.mjs"), define, plugins: [standIns()] });
  for (const entryPoint of ["src/managed-claude-routing.mjs", "src/context-worker.mjs"])
    await build({ ...sidecar, entryPoints: [entryPoint], outfile: join(fallback, entryPoint.split("/").pop()) });
  copyFileSync(join(root, "src", "cli.mjs"), join(fallback, "cli.mjs"));
  // The approved paths after the switch: the original reduced to its inert CLI
  // bridge in a new directory, the candidate retired.
  copyFileSync(join(root, "src", "cli.mjs"), join(oldRoot, "cli.mjs"));
  renameSync(oldRoot, retiredRoot);
  renameSync(candidate, retiredCandidate);
  writeFileSync(join(hostProfile, "plugins-data", "audit.log"), ["attempt", "ok"].map((outcome) => JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "fixture", outcome })).join("\n") + "\n");
  writeFileSync(join(stage, "candidate-attempt.json"), JSON.stringify({ pid: context.pid, hostPid: process.pid }));
  writeFileSync(join(stage, "candidate-writer.json"), JSON.stringify({ stage, sqliteId: spec.sqliteId, pid: context.pid, contextPid: context.contextPid }));
  // seal-rollback's Claude ledger evidence, written under the conditions the
  // publisher asserts before writing it: the candidate created the ledger, Core
  // fixed that very file (its fileId is the file's physical identity), and the
  // candidate's writers are retired. Unoverwritable, like the publisher's.
  const coreState = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
  assert.equal(claudeLedgerPhase(coreState), "fixed", "the candidate era fixed Core's Claude ledger record");
  assert.equal(claudeLedgerFileId(coreState), sha(identity(claudeLedger)), "Core's fileId names the ledger's physical identity");
  const evidence = join(stage, "claude-ledger-evidence.json");
  writeFileSync(evidence, JSON.stringify({
    stage, stateDirId: spec.stateDirId, sqliteId: spec.sqliteId, runtimeId: spec.runtimeId,
    ledgerFileId: sha(identity(claudeLedger)), writer: { pid: context.pid, contextPid: context.contextPid },
    time: new Date().toISOString(),
  }), { flag: "wx", mode: 0o600 });
  const files = {};
  for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
    copyFileSync(join(stateDir, name), join(backup, name));
    files[name] = sha(readFileSync(join(backup, name)));
  }
  writeFileSync(join(backup, "handoff.json"), JSON.stringify({ stage, runtimeId: spec.runtimeId, files, attempted: true, schema: 6 }));
  site = Object.freeze({
    base, stage, home, stateDir, claudeLedger, core, fallback, backup, journal, writeJournal, model, spec, evidence, applied, outbound, cliCalls, state, ledger,
    claudeBefore: await ledger(claudeLedger),
    coreBefore: await ledger(core),
    stateBefore: await state(),
    start: (options) => launch(join(fallback, "main.mjs"), "fallback", options),
    // Any other entry built the way a package is (the old ordinary below).
    launchEntry: (entry, options) => launch(entry, "fallback", options),
    // The residual selection file as the switch leaves it (handoff included).
    selection: candidateSelection,
  });
  return site;
}

// Starts the formal fallback entry and expects a refusal; proves it touched
// nothing (the lock included, whether present or not) and did not establish.
async function refused(h, t, options, pattern) {
  const lock = join(h.stateDir, "worker.lock");
  const established = join(h.stage, "fallback-established.json");
  const fingerprints = () => ({ claude: existsSync(h.claudeLedger) ? sha(readFileSync(h.claudeLedger)) : null, evidence: existsSync(h.evidence) ? sha(readFileSync(h.evidence)) : null, core: sha(readFileSync(h.core)), state: sha(readFileSync(join(h.stateDir, "state.json"))), journal: sha(readFileSync(h.journal)), lock: existsSync(lock), established: existsSync(established) ? sha(readFileSync(established)) : null });
  const before = fingerprints();
  const calls = h.cliCalls().length, applied = h.applied().length;
  const f = h.start(options);
  const outcome = await f.request("activate", {}, "fallback activation");
  assert.equal(outcome.type, "refused");
  assert.match(outcome.error, pattern);
  await f.exited;
  assert.deepEqual(fingerprints(), before, "the refusal touched no file and left the lock and the established flag as it found them");
  assert.equal(h.cliCalls().length, calls, "no CLI call during the refusal");
  assert.equal(h.applied().length, applied, "no send during the refusal");
  t.diagnostic(`refused: ${outcome.error}`);
  return f;
}

test(
  "the formal fallback entry refuses, before touching the site: a changed Core ledger, a live writer lock, an unresolved credential journal, a foreign HOME",
  { timeout: 120000, skip },
  async (t) => {
    const h = await harness();
    assert.deepEqual((await h.state()).worker.lifecycle, "stopped");
    // The seal's hashes cover Core's files; a changed Core ledger is refused
    // before anything else (the flag is not yet established).
    const db = new DatabaseSync(h.core);
    db.exec("CREATE TABLE tampered(x)");
    db.close();
    await refused(h, t, {}, /Handoff backup no longer matches the stopped-state originals/);
    copyFileSync(join(h.backup, "conversations.sqlite"), h.core);
    // One real activation establishes the flag; from here on the entry reads the
    // established record instead of the backup hashes, so each later guard is
    // reached with only its own condition open.
    const first = h.start();
    const opened = await first.request("activate", {}, "fallback activated");
    assert.equal(opened.type, "activated", opened.error);
    await first.request("deactivate", {}, "fallback stopped");
    await first.exited;
    assert.equal(existsSync(join(h.stage, "fallback-established.json")), true);
    const lock = join(h.stateDir, "worker.lock");
    writeFileSync(lock, String(process.pid));
    await refused(h, t, {}, /Legacy writer still owns the state/);
    rmSync(lock);
    h.writeJournal({ fixture: { phase: "pending" } });
    await refused(h, t, {}, /Unresolved credential journal; a writing intent remains outstanding/);
    h.writeJournal({});
    // The loader guard is the real one: a HOME that is not the site's refuses.
    await refused(h, t, { homeDir: h.base }, /Unexpected fallback loader/);
    assert.equal(h.applied().length, 1, "no send beyond the candidate era's ordinary one");
  },
);

test(
  "the established formal fallback entry reopens the stopped two-ledger site: same two ledger files, every Claude row preserved, old claim denied, uncertain not re-sent, the rolled-back target's new sources fenced with one notice to the owner (its handover is still in effect), the other project's new source ordinary through the Orca CLI, Core rows kept",
  { timeout: 180000, skip },
  async (t) => {
    const h = await harness();
    const claudeBytes = readFileSync(h.claudeLedger);
    const appliedBefore = h.applied().length, outboundBefore = h.outbound().length, requestsBefore = h.model.requests.length;
    const establishedBytes = readFileSync(join(h.stage, "fallback-established.json"));
    const callsBefore = h.cliCalls().length;
    const f = h.start();
    const outcome = await f.request("activate", {}, "fallback activated");
    assert.equal(outcome.type, "activated", outcome.error);
    await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
    await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP-Q", "other connection");
    assert.equal(readFileSync(join(h.stateDir, "worker.lock"), "utf8"), String(f.child.pid), "the fallback process holds the writer lock");
    // The claimed sources of the candidate's era: redelivered, never served.
    // (The fallback's ingress settles inside its own connection; the
    // acknowledgement proves only delivery to the SDK's registered handler.)
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.") });
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb2", "Return the remembered word") });
    // New sources of the rolled-back target in the owner's private chat: the
    // route is gone, the handover record still fences that chat — the owner is
    // told once per process, the sources are not executed and never ordinary.
    const notices = () => h.outbound().slice(outboundBefore).filter((o) => /claude_handover_without_route/.test(JSON.stringify(o)));
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb3", "ordinary after rollback") });
    await eventually(() => notices().length === 1, "the owner's one notice", 30000);
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb9", "still fenced") });
    await f.request("emit", { appId: "FAKE-APP-Q", event: otherEvent("om_other1") });
    await eventually(() => h.applied().some((a) => a.handle === "tq" && /"text":"ordinary private request om_other1"/.test(a.text)), "the other project's ordinary send", 30000);
    const coreLive = await h.ledger(h.core);
    t.diagnostic(`Core tables while open: ${Object.keys(coreLive.tables).join(", ")}`);
    const established = JSON.parse(readFileSync(join(h.stage, "fallback-established.json"), "utf8"));
    assert.deepEqual(established, { stage: h.stage, sqliteId: h.spec.sqliteId, initialHash: JSON.parse(readFileSync(join(h.backup, "handoff.json"), "utf8")).files["conversations.sqlite"] });
    assert.ok(establishedBytes.equals(readFileSync(join(h.stage, "fallback-established.json"))), "the established record is not rewritten");
    await f.request("deactivate", {}, "fallback stopped");
    await f.exited;
    assert.equal(existsSync(join(h.stateDir, "worker.lock")), false, "the lock is released on stop");
    // Claude's independent ledger: same file, byte for byte. With Core's record
    // fixed, the residual claims reader opens it read-only — not even the
    // header page is re-stamped (an unregistered path was opened for writing).
    const after = await h.ledger(h.claudeLedger);
    assert.equal(after.identity, h.claudeBefore.identity, "the Claude ledger is the same file");
    const pages = changedPages(claudeBytes, readFileSync(h.claudeLedger));
    t.diagnostic(`Claude ledger ${h.claudeBefore.sha.slice(0, 12)} -> ${after.sha.slice(0, 12)}: pages ${JSON.stringify(pages)}`);
    assert.deepEqual(pages, [], "the Claude ledger is byte-identical after the fallback activation");
    assert.deepEqual(changedTables(h.claudeBefore, after), {}, "every Claude ledger row is preserved");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "uncertain"]);
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id), ["om_rb1", "om_rb2"], "no new claim");
    assert.equal(h.model.requests.length, requestsBefore, "no Claude turn without the route");
    // The one outbound message is the notice; the uncertain reply is not re-sent.
    const sent = h.outbound().slice(outboundBefore);
    assert.equal(sent.length, 1, "exactly one notice to the owner, nothing else");
    assert.match(JSON.parse(sent[0].data.content).text, /Claude 私聊路由已暂停（claude_handover_without_route）/);
    assert.equal(sent[0].data.receive_id, "oc_dm", "to the owner's private chat the anchor names");
    // The claimed sources and the fenced target never reached the ordinary path.
    const served = h.applied().slice(appliedBefore);
    assert.deepEqual(served.map((a) => a.handle), ["tq"]);
    const s = await h.state();
    assert.deepEqual(s.deliveries.filter((d) => ["om_rb1", "om_rb2", "om_rb3", "om_rb9"].includes(d[3])).map((d) => d[3]), [], "claimed and fenced sources have no Core record");
    assert.deepEqual(s.events.filter((e) => ["om_rb1", "om_rb2", "om_rb3", "om_rb9"].includes(e[1])), []);
    // Core: same file, every row kept, only rows added.
    const coreAfter = await h.ledger(h.core);
    assert.equal(coreAfter.identity, h.coreBefore.identity, "Core's ledger is the same file");
    const delta = changedTables(h.coreBefore, coreAfter);
    t.diagnostic(`Core row delta: ${JSON.stringify(delta)}`);
    for (const [name, d] of Object.entries(delta)) assert.equal(d.removed, 0, name + " keep every row");
    for (const name of ["deliveries", "messages", "events", "decisions"]) {
      const before = h.stateBefore[name];
      assert.deepEqual((await h.state())[name].slice(0, before.length), before, name + " keep their disposition");
    }
    assert.deepEqual((await h.state()).deliveries.slice(h.stateBefore.deliveries.length).map((d) => d[1]), ["q"], "only the other project's new source is recorded");
    // Every CLI call of this activation went to the fixture's owner terminals.
    assert.deepEqual([...new Set(h.cliCalls().slice(callsBefore).map((call) => call.slice(0, 2).join(" ")))].sort(), ["terminal list", "terminal read", "terminal send"]);
    assert.deepEqual(f.received.filter((m) => m.type === "unhandledRejection"), []);
  },
);

test(
  "restart: after the fallback wrote ordinarily, the next start on the same two ledgers keeps every Claude row and Core's top-level claudeLedger record, still denies the once-claimed sources, fences the target's new source with one notice again, and writes the other project ordinarily again",
  { timeout: 180000, skip },
  async (t) => {
    const h = await harness();
    const claudeBytes = readFileSync(h.claudeLedger);
    const claudeBefore = await h.ledger(h.claudeLedger);
    const coreBefore = await h.ledger(h.core);
    const stateRaw = () => JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
    const recordBefore = stateRaw().claudeLedger ?? null;
    const stateBefore = await h.state();
    const appliedBefore = h.applied().length,
      outboundBefore = h.outbound().length,
      requestsBefore = h.model.requests.length;
    const f = h.start();
    const outcome = await f.request("activate", {}, "fallback restarted");
    assert.equal(outcome.type, "activated", outcome.error);
    await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
    await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP-Q", "other connection");
    assert.equal(readFileSync(join(h.stateDir, "worker.lock"), "utf8"), String(f.child.pid), "the restarted fallback holds the writer lock");
    // The once-claimed sources, redelivered to the restarted fallback.
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.") });
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb2", "Return the remembered word") });
    // New sources: the target's is fenced (one notice per process), the other
    // project's is an ordinary write.
    const notices = () => h.outbound().slice(outboundBefore).filter((o) => /claude_handover_without_route/.test(JSON.stringify(o)));
    await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb5", "ordinary after restart") });
    await eventually(() => notices().length === 1, "the owner's one notice", 30000);
    await f.request("emit", { appId: "FAKE-APP-Q", event: otherEvent("om_other0") });
    await eventually(() => h.applied().some((a) => a.handle === "tq" && /om_other0/.test(a.text)), "the other project's ordinary send", 30000);
    await f.request("deactivate", {}, "fallback stopped");
    await f.exited;
    assert.equal(existsSync(join(h.stateDir, "worker.lock")), false, "the lock is released on stop");
    // The Claude ledger: same file, byte for byte (read-only residual).
    const after = await h.ledger(h.claudeLedger);
    assert.equal(after.identity, claudeBefore.identity, "the Claude ledger is the same file");
    assert.deepEqual(changedPages(claudeBytes, readFileSync(h.claudeLedger)), [], "byte-identical after the restart");
    assert.deepEqual(changedTables(claudeBefore, after), {}, "every Claude ledger row is preserved");
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id), ["om_rb1", "om_rb2"], "the old dedup (claims) is kept, no new claim");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "uncertain"], "the uncertain reply stays uncertain");
    assert.deepEqual(stateRaw().claudeLedger ?? null, recordBefore, "Core's top-level claudeLedger record is kept");
    assert.equal(h.model.requests.length, requestsBefore, "no Claude turn");
    const sent = h.outbound().slice(outboundBefore);
    assert.equal(sent.length, 1, "one notice to the owner; the uncertain reply is not re-sent, nothing else is sent");
    assert.match(JSON.parse(sent[0].data.content).text, /claude_handover_without_route/);
    const served = h.applied().slice(appliedBefore);
    assert.deepEqual(served.map((a) => a.handle), ["tq"], "only the other project's new source was served");
    assert.equal(served.some((a) => /WORD-rb[12]|remembered word|ordinary after restart/.test(a.text)), false, "the claimed and fenced sources never took the ordinary path");
    // Core: same file, every row kept, earlier dispositions unchanged.
    const coreAfter = await h.ledger(h.core);
    assert.equal(coreAfter.identity, coreBefore.identity, "Core's ledger is the same file");
    for (const [name, d] of Object.entries(changedTables(coreBefore, coreAfter)))
      assert.equal(d.removed, 0, name + " keep every row");
    for (const name of ["deliveries", "messages", "events", "decisions"])
      assert.deepEqual((await h.state())[name].slice(0, stateBefore[name].length), stateBefore[name], name + " keep their disposition");
    t.diagnostic(
      `restart: Claude rows kept (${Object.values(after.tables).reduce((n, rows) => n + rows.length, 0)}), claudeLedger record ${recordBefore ? "kept" : "absent in this site"}, claimed sources denied, ordinary writes ${served.length}`,
    );
  },
);


// R3 at the entry. The former gap: the guards hashed only Core's files, so a
// removed Claude ledger let the once-claimed source fall to the ordinary path.
// The ledger is moved aside rather than deleted and copied back: Core's record
// and the seal's evidence name the file by its physical identity.
test(
  "gone ledger: with managed-claude.sqlite removed the formal fallback entry refuses before touching the site — with seal-rollback's evidence, without it, and with a residual selection naming another project — so no claimed or answered source falls to the ordinary path",
  { timeout: 120000, skip },
  async (t) => {
    const h = await harness();
    const claudeSha = sha(readFileSync(h.claudeLedger)),
      claudeId = identity(h.claudeLedger);
    const aside = join(h.stage, "claude-ledger.aside"),
      receiptAside = join(h.stage, "evidence.aside");
    const file = join(h.stateDir, "claude-routing.json");
    renameSync(h.claudeLedger, aside);
    try {
      const appliedBefore = h.applied().length,
        outboundBefore = h.outbound().length,
        requestsBefore = h.model.requests.length;
      await refused(h, t, {}, /Claude ledger evidence names no file/);
      // Without the receipt the refusal names Core's record instead.
      renameSync(h.evidence, receiptAside);
      await refused(h, t, {}, /Fallback Claude ledger is gone while Core still records it/);
      renameSync(receiptAside, h.evidence);
      // The cross boundary kept as a red case: the ledger is gone and a
      // residual selection names the other project too. The ledger refusal
      // comes first, so nothing is composed and that project's answered source
      // om_q1 cannot run again on the ordinary path.
      writeFileSync(
        file,
        JSON.stringify({
          projects: [target, { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" }],
          profile: h.selection.profile,
        }),
        { mode: 0o600 },
      );
      await refused(h, t, {}, /Claude ledger evidence names no file/);
      assert.equal(h.applied().length, appliedBefore, "nothing was served");
      assert.equal(h.outbound().length, outboundBefore, "nothing was sent");
      assert.equal(h.model.requests.length, requestsBefore, "no Claude turn");
      t.diagnostic("gone ledger: refused three ways (with the seal's evidence, without it, with a residual selection naming p and q); nothing served, sent or composed");
    } finally {
      rmSync(file, { force: true });
      if (existsSync(receiptAside)) renameSync(receiptAside, h.evidence);
      if (existsSync(aside)) renameSync(aside, h.claudeLedger);
    }
    assert.equal(sha(readFileSync(h.claudeLedger)), claudeSha, "the ledger is back byte for byte");
    assert.equal(identity(h.claudeLedger), claudeId, "and as the same file");
  },
);

// The staged record decides the scope: a residual selection naming a project
// prepare did not authorize refuses the whole activation instead of guessing
// which routes to keep.
test(
  "scope: a residual selection naming a project the staged record did not authorize refuses the formal fallback entry before anything is composed, called or served",
  { timeout: 120000, skip },
  async (t) => {
    const h = await harness();
    const file = join(h.stateDir, "claude-routing.json");
    writeFileSync(
      file,
      JSON.stringify({
        projects: [target, { projectId: "r", ownerId: "FAKE-OWNER-R", appId: "FAKE-APP-R" }],
        profile: h.selection.profile,
      }),
      { mode: 0o600 },
    );
    try {
      await refused(h, t, {}, /Fallback Claude selection is not attributable to the staged scope/);
    } finally {
      rmSync(file, { force: true });
    }
  },
);

// Acceptance for the rollback package (this round's ruling): the candidate
// lineage's own fallback entry, with the switched Claude route explicitly
// disabled and the read-only claim/record fence kept; another project's
// independent route must not be stopped by mistake. Both are real tests since
// the fallback entry hands the options-receiving activatePlugin the scope the
// staged record attributes (it used to hand {claudeSelectionFile:false} to
// main.mjs's default export, which dropped it).
// Runs one fallback start against a residual selection file; stops the entry
// and clears the file and the lock even when an assertion fails, so the next
// scenario starts from a stopped site.
async function withResidualSelection(h, selection, run) {
  const file = join(h.stateDir, "claude-routing.json");
  writeFileSync(file, JSON.stringify(selection), { mode: 0o600 });
  const f = h.start();
  try {
    return await run(f);
  } finally {
    if (f.child.exitCode === null && f.child.signalCode === null) {
      await f.request("deactivate", {}, "fallback stopped").catch(() => {});
      await Promise.race([f.exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    }
    rmSync(file, { force: true });
    rmSync(join(h.stateDir, "worker.lock"), { force: true });
  }
}

test(
  "acceptance R1: a residual claude-routing.json naming only the rolled-back target does not re-compose the switched route on the formal fallback entry; with the target's handover still in effect its new source is fenced with one notice to the owner, the other project stays ordinary, and the old claims stay denied",
  { timeout: 180000, skip },
  async (t) => {
    const h = await harness();
    const appliedBefore = h.applied().length,
      outboundBefore = h.outbound().length,
      requestsBefore = h.model.requests.length;
    await withResidualSelection(h, h.selection, async (f) => {
      const outcome = await f.request("activate", {}, "fallback activated with the residual selection");
      assert.equal(outcome.type, "activated", outcome.error);
      await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
      await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP-Q", "other connection");
      await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb4", "Remember WORD-rb4. Reply OK.") });
      const notices = () => h.outbound().slice(outboundBefore).filter((o) => /claude_handover_without_route/.test(JSON.stringify(o)));
      await eventually(() => notices().length === 1, "the owner's one notice for the fenced target", 20000).catch(() => {
        throw new Error(
          `the residual selection re-composed the switched route: Claude replies ${h.outbound().length - outboundBefore}, model requests ${h.model.requests.length - requestsBefore}, ordinary sends ${JSON.stringify(h.applied().slice(appliedBefore).map((a) => a.handle))}`,
        );
      });
      // The old claim, redelivered under the suspension: still denied.
      await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.") });
      await f.request("emit", { appId: "FAKE-APP-Q", event: otherEvent("om_other2") });
      await eventually(() => h.applied().some((a) => a.handle === "tq" && /om_other2/.test(a.text)), "the other project stays ordinary", 30000);
      await f.request("deactivate", {}, "fallback stopped");
      await f.exited;
      assert.deepEqual(f.received.filter((m) => m.type === "unhandledRejection"), []);
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(h.model.requests.length, requestsBefore, "no Claude turn");
    assert.equal(h.outbound().length, outboundBefore + 1, "one notice to the owner, no Claude reply");
    assert.deepEqual(h.applied().slice(appliedBefore).map((a) => a.handle), ["tq"], "the target's new source is fenced, not ordinary; its old claim is not served");
    const after = await h.ledger(h.claudeLedger);
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id), ["om_rb1", "om_rb2"], "no new claim for the rolled-back target");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "uncertain"], "the uncertain reply stays uncertain");
    t.diagnostic("residual selection naming the target only: no Claude turn, the target's new source fenced with one notice (handover in effect), other project ordinary, old claims kept");
  },
);

test(
  "acceptance R2: with a residual selection naming the rolled-back target and another project's independent Claude route, the fallback keeps that route, fences the switched target's anchor chat, denies its old claim, and leaves a third project on the ordinary path",
  { timeout: 180000, skip },
  async (t) => {
    const h = await harness();
    const appliedBefore = h.applied().length,
      outboundBefore = h.outbound().length,
      requestsBefore = h.model.requests.length;
    const independent = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };
    await withResidualSelection(h, { projects: [target, independent], profile: h.selection.profile }, async (f) => {
      const outcome = await f.request("activate", {}, "fallback activated with the residual selection");
      assert.equal(outcome.type, "activated", outcome.error);
      await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
      await f.wait((m) => m.type === "connected" && m.appId === "FAKE-APP-Q", "other connection");
      // The target's old claim, redelivered while only the other project's
      // route is composed: the shared ledger must still deny it.
      await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.") });
      // The target's new source while the other project's route is composed:
      // the record still fences the anchor chat, so it must not fall through
      // to the ordinary path merely because the selection has a survivor.
      await f.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb6", "Remember WORD-rb6. Reply OK.") });
      const notices = () => h.outbound().slice(outboundBefore).filter((o) => /claude_handover_without_route/.test(JSON.stringify(o)));
      await eventually(() => notices().length === 1, "the owner's one notice for the fenced target", 20000).catch(() => {
        throw new Error(
          `the switched target was neither re-assembled nor fenced: Claude replies ${h.outbound().length - outboundBefore}, model requests ${h.model.requests.length - requestsBefore}, ordinary sends ${JSON.stringify(h.applied().slice(appliedBefore).map((a) => a.handle))}`,
        );
      });
      await f.request("emit", { appId: "FAKE-APP-Q", event: privateEventFor("om_q_claude1", "Remember WORD-q1. Reply OK.", { chat: "oc_other", actor: "FAKE-OWNER-Q" }) });
      await eventually(() => h.outbound().slice(outboundBefore).find((o) => replyBody(o) === "stored WORD-q1"), "the independent route's Claude reply", 90000).catch(() => {
        throw new Error(
          `the independent route was stopped by mistake: ordinary sends ${JSON.stringify(h.applied().slice(appliedBefore).map((a) => a.handle))}, Claude replies ${h.outbound().length - outboundBefore}`,
        );
      });
      await eventually(() => h.model.requests.length === requestsBefore + 1, "the independent route's Claude turn", 30000);
      await f.request("emit", {
        appId: "FAKE-APP",
        event: privateEventFor("om_p_other_chat1", "target project's other private chat", {
          chat: "oc_other",
        }),
      });
      await eventually(
        () => h.applied().some((a) => a.handle === "tp" && /"text":"target project's other private chat"/.test(a.text)),
        "the target's non-anchor private chat stays ordinary",
        30000,
      );
      await f.request("emit", { appId: "FAKE-APP-R", event: ordinaryEvent("om_r_ordinary1") });
      await eventually(
        () => h.applied().some((a) => a.handle === "tr" && /"text":"ordinary project request om_r_ordinary1"/.test(a.text)),
        "the third project's ordinary send",
        30000,
      );
      await f.request("deactivate", {}, "fallback stopped");
      await f.exited;
    });
    // The independent route's whole Claude turn has passed since the old
    // claim arrived: an ordinary serve of it would long since have been written.
    const served = h.applied().slice(appliedBefore);
    assert.deepEqual(served.map((a) => a.handle).sort(), ["tp", "tr"], "the target's non-anchor chat and the third project take the ordinary path");
    assert.doesNotMatch(JSON.stringify(served), /WORD-rb1|WORD-rb6/, "the target's old claim and new anchor source are never ordinary");
    assert.equal(h.outbound().length, outboundBefore + 2, "one target notice and the independent route's reply");
    const after = await h.ledger(h.claudeLedger);
    assert.deepEqual(after.tables.claude_dm_sources.map((c) => c.message_id).sort(), ["om_q_claude1", "om_rb1", "om_rb2"], "one new claim, the independent route's own; none for the rolled-back target");
    t.diagnostic("residual selection naming the target and an independent route: independent route kept (one Claude turn), switched target's old claim denied and its new anchor source fenced with one notice, the third project served ordinarily");
  },
);

// The r13-recorded rollback target: the ordinary package of 772e40f, built as
// a package from a checkout named by CINGCING_OLD_ORDINARY_ROOT (its
// node_modules may be a link to this tree's: the lockfile is identical).
let oldOrdinaryEntry;
async function oldOrdinary(h) {
  if (oldOrdinaryEntry) return oldOrdinaryEntry;
  const oldRoot = process.env.CINGCING_OLD_ORDINARY_ROOT;
  const out = join(h.base, "old-ordinary");
  mkdirSync(out, { recursive: true });
  await build({ ...pair, absWorkingDir: oldRoot, entryPoints: [join(oldRoot, "src", "main.mjs")], outfile: join(out, "main.mjs"), plugins: [standIns()] });
  for (const name of ["context-worker.mjs", "managed-group-routing.mjs"])
    await build({ ...sidecar, absWorkingDir: oldRoot, entryPoints: [join(oldRoot, "src", name)], outfile: join(out, name) });
  oldOrdinaryEntry = join(out, "main.mjs");
  return oldOrdinaryEntry;
}

test(
  "old ordinary 772e40f on the Claude-switched site: it activates, leaves managed-claude.sqlite and Core's claudeLedger record in place, and serves the once-claimed source as an ordinary message — the old dedup is bypassed, so a switched site must roll back to the paired fallback of its own tree",
  { timeout: 180000, skip: skip || (process.env.CINGCING_OLD_ORDINARY_ROOT ? false : "CINGCING_OLD_ORDINARY_ROOT (a 772e40f checkout) is not set") },
  async (t) => {
    const h = await harness();
    const entry = await oldOrdinary(h);
    const claudeBytes = readFileSync(h.claudeLedger);
    const stateRaw = () => JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
    const recordBefore = stateRaw().claudeLedger ?? null;
    const appliedBefore = h.applied().length,
      outboundBefore = h.outbound().length,
      callsBefore = h.cliCalls().length;
    const stateBefore = await h.state();
    const o = h.launchEntry(entry);
    const outcome = await o.request("activate", {}, "old ordinary activated");
    assert.equal(outcome.type, "activated", "no guard refuses a switched site: " + outcome.error);
    await o.wait((m) => m.type === "connected" && m.appId === "FAKE-APP", "target connection");
    // The uncertain reply's own source: claimed by the Claude ledger, no Core
    // record (the earlier scenarios only redelivered om_rb1 without the ledger,
    // which gave that one a Core record of its own).
    await o.request("emit", { appId: "FAKE-APP", event: privateEventFor("om_rb2", "Return the remembered word") });
    const served = await eventually(() => h.applied().slice(appliedBefore).find((a) => /"text":"Return the remembered word/.test(a.text)), "the once-claimed source served ordinarily", 30000).catch((error) => {
      const now = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
      throw new Error(
        error.message +
          "\nCLI calls: " + JSON.stringify(h.cliCalls().slice(callsBefore)) +
          "\napplied: " + JSON.stringify(h.applied().slice(appliedBefore)) +
          "\nmessages delta: " + JSON.stringify(now.messages.slice(stateBefore.messages.length).map((m) => [m.direction, m.kind, m.status, m.source?.messageId, m.target?.id])) +
          "\nlog tail: " + o.log.join("").slice(-3000),
      );
    });
    assert.equal(served.handle, "tp", "served to the target's own terminal");
    await o.request("deactivate", {}, "old ordinary stopped");
    await o.exited;
    // The file and the record are still there: that proves nothing about dedup.
    assert.equal(sha(readFileSync(h.claudeLedger)), sha(claudeBytes), "managed-claude.sqlite is untouched by the old package");
    assert.deepEqual(stateRaw().claudeLedger ?? null, recordBefore, "Core's top-level claudeLedger record survives the old package's rewrite");
    assert.equal(h.outbound().length, outboundBefore, "no Claude reply");
    t.diagnostic(
      `old ordinary 772e40f: the uncertain reply's claimed source om_rb2 served ordinarily (${served.handle}); managed-claude.sqlite unchanged; claudeLedger record ${recordBefore ? "kept" : "absent in this site"}`,
    );
  },
);
