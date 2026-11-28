#!/usr/bin/env node
// System-test supervisor for the Claude private-chat route through the normal
// packaged entry. It builds the ordinary package (scripts/build.mjs), enables
// the route the way the normal package does (claude-routing.json in an isolated
// state directory), drives synthetic Feishu private-chat events through the
// real ingress parser, the managed ledger, the real Claude Code CLI and an
// isolated loopback model, and records correlatable receipts. The live profile
// scenarios use the test-local stand-in executable and a synthetic credential
// instead: no network connection is ever opened there.
//
//   node scripts/claude-st/run.mjs                      # full run, temporary site
//   node scripts/claude-st/run.mjs --keep               # keep the site for inspection
//   node scripts/claude-st/run.mjs --root DIR           # use (and keep) a given site
//   node scripts/claude-st/run.mjs --audit              # read-only resource audit only
//   node scripts/claude-st/run.mjs --package DIR        # test a given package dir
//   node scripts/claude-st/run.mjs --package DIR --skip-build
//   node scripts/claude-st/run.mjs --evidence FILE      # evidence copy
//
// Nothing here reaches Feishu, the live model gateway, the production state
// directory, the real Orca profile or host. Nothing here changes src/.
import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../../src/core.mjs";
import { localModel } from "../claude-validation/model.mjs";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const workerModule = join(repo, "scripts/claude-st/worker.mjs");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const execute = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
const ids = {
  project: "st-project",
  owner: "st_owner",
  app: "st_app",
  chat: "oc_st_dm",
  other: "st-other",
  otherOwner: "st_other_owner",
  otherApp: "st_other_app",
  otherChat: "oc_st_other",
  // The live profile's own project: an enrollment is bound to one profile per
  // conversation, so the live scenarios never share the fixture project's.
  live: "st-live",
  liveOwner: "st_live_owner",
  liveApp: "st_live_app",
  liveChat: "oc_st_live",
};
const productionState = join(process.env.HOME ?? "", ".local/share/cingcing");
const gatewaySettings = join(process.env.HOME ?? "", ".claude/settings.json");

const evidence = {
  tool: "scripts/claude-st/run.mjs",
  startedAt: new Date().toISOString(),
  synthetic: true,
  preflight: {},
  package: {},
  site: {},
  model: {},
  scenarios: {},
  failures: [],
};

// ---------------------------------------------------------------- preflight
async function findClaude() {
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await execute(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      return {
        path: binary,
        version: stdout.trim(),
        qualified: stdout.trim().startsWith("2.1.81 "),
      };
    } catch {}
  }
  return null;
}
function gateway() {
  // Presence and destination only. The token value is never read into evidence.
  try {
    const env = JSON.parse(readFileSync(gatewaySettings, "utf8")).env ?? {};
    return {
      file: "~/.claude/settings.json",
      baseUrl: env.ANTHROPIC_BASE_URL ?? null,
      opusModel: env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? null,
      hasAuthToken:
        typeof env.ANTHROPIC_AUTH_TOKEN === "string" &&
        env.ANTHROPIC_AUTH_TOKEN.length > 0,
    };
  } catch (error) {
    return { file: "~/.claude/settings.json", error: error.code ?? String(error) };
  }
}
function productionInventory() {
  // Names, sizes and mtimes only; no production content is read here.
  const entries = [];
  const walk = (dir, prefix) => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      const file = join(dir, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) walk(file, name + "/");
      else if (entry.isFile()) {
        const s = statSync(file);
        entries.push([name, s.size, Math.floor(s.mtimeMs)]);
      }
    }
  };
  walk(productionState, "");
  return entries;
}
function production() {
  const structural = (file) => {
    try {
      const s = JSON.parse(readFileSync(file, "utf8"));
      return {
        projects: s.projects?.length ?? 0,
        active: (s.projects ?? []).filter((p) => p.status === "active").length,
        ownerPilotLedgerPresent: typeof s.ownerPilotLedger?.projectId === "string",
        managedActivations: (s.managedRuntimeRoutes?.activations ?? []).length,
        claudeHandoverKey: Object.keys(s).some((k) => /claude/i.test(k)),
      };
    } catch (error) {
      return { error: error.code ?? String(error) };
    }
  };
  const lock = join(productionState, "worker.lock");
  return {
    directory: productionState,
    state: structural(join(productionState, "state.json")),
    workerLockPid: existsSync(lock) ? readFileSync(lock, "utf8").trim() : null,
    claudeRoutingFile: existsSync(join(productionState, "claude-routing.json")),
    claudeLedger: existsSync(join(productionState, "managed-claude.sqlite")),
    settingsMtime: existsSync(gatewaySettings)
      ? Math.floor(statSync(gatewaySettings).mtimeMs)
      : null,
  };
}
function orcaVersion() {
  try {
    return execFileSync("/Applications/Orca.app/Contents/Resources/bin/orca", ["--version"], {
      encoding: "utf8",
      timeout: 10000,
      env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" },
    }).trim();
  } catch (error) {
    return "unavailable: " + (error.code ?? error.message);
  }
}
// `orca plugin validate <package> --json`: the installer's own read-only check
// of the staged plugin (scripts/install.mjs), never an install.
function orcaValidate(packageDir) {
  try {
    const out = JSON.parse(
      execFileSync("/Applications/Orca.app/Contents/Resources/bin/orca", ["plugin", "validate", packageDir, "--json"], {
        encoding: "utf8",
        timeout: 60000,
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" },
        maxBuffer: 8 * 1024 * 1024,
      }),
    );
    return {
      ok: out.ok === true,
      valid: out.result?.valid === true,
      errors: out.result?.errors ?? null,
      pluginKey: out.result?.plugin?.pluginKey ?? null,
      version: out.result?.plugin?.version ?? null,
    };
  } catch (error) {
    return { ok: false, valid: false, error: String(error?.message ?? error).slice(0, 300) };
  }
}
function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}
function gitClean() {
  try {
    return (
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
        cwd: repo,
        encoding: "utf8",
      }).trim() === ""
    );
  } catch {
    return null;
  }
}
async function preflight() {
  const claude = await findClaude();
  return {
    node: process.version,
    nodeSqlite: Number(process.versions.node.split(".")[0]) >= 24,
    claude,
    claudeQualified: claude?.qualified ?? false,
    orca: {
      version: orcaVersion(),
      loaderPresent: existsSync(
        "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js",
      ),
      // The real Orca profile is never used by this tool: the host is a stub.
      isolatedProfileSelector: "HOME + ORCA_USER_DATA_PATH (reserved for Tier B)",
    },
    gateway: gateway(),
    production: production(),
    productionInventory: productionInventory().length,
    repo: { head: gitHead(), clean: gitClean() },
    feishuTestApp: feishuTestAppEvidence(),
  };
}
function feishuTestAppEvidence() {
  // Read-only structural facts: which app ids the production plugin holds
  // secrets for, and whether any of them is marked as a test app. Values are
  // never read; only presence and count.
  const dir = join(
    process.env.HOME ?? "",
    "Library/Application Support/orca/plugins-data/local.cingcing",
  );
  const file = join(dir, "secrets.json.enc");
  let state;
  try {
    state = JSON.parse(readFileSync(join(productionState, "state.json"), "utf8"));
  } catch {
    state = {};
  }
  const apps = (state.projects ?? []).map((p) => p.appId);
  return {
    secretsFilePresent: existsSync(file),
    secretsFileMode: existsSync(file) ? (statSync(file).mode & 0o777).toString(8) : null,
    productionProjects: apps.length,
    productionAppIds: [...new Set(apps)].length,
    testAppIdentified: false,
    note: "No dedicated Feishu test app is declared anywhere on disk; the encrypted secrets store holds only the production projects' app:/token: keys.",
  };
}

// ---------------------------------------------------------------- site
async function createSite(packageDir) {
  const root =
    (value("--root") && resolve(value("--root"))) ||
    (await mkdtemp(join(tmpdir(), "cingcing-claude-st-")));
  const home = join(root, "home"),
    stateDir = join(home, ".local/share/cingcing"),
    profile = join(root, "orca-profile"),
    workspace = join(root, "workspace"),
    tmp = join(root, "tmp"),
    bin = join(root, "bin");
  for (const dir of [stateDir, profile, join(workspace, "selected"), join(workspace, "other"), join(workspace, "live"), tmp, bin])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  // The worker refuses to start outside a site marked by this tool.
  const marker = join(root, "site.json");
  await writeFile(marker, JSON.stringify({ tool: evidence.tool, synthetic: true }), {
    mode: 0o600,
  });
  // Sandbox PATH: the CLI is a node script with an env shebang, so node must
  // be resolvable; the real orca CLI is deliberately not on it.
  await symlink(process.execPath, join(bin, "node"));
  const claude = await findClaude();
  if (claude) await symlink(claude.path, join(bin, "claude"));
  return {
    root,
    home,
    stateDir,
    profile,
    workspace: { selected: join(workspace, "selected"), other: join(workspace, "other"), live: join(workspace, "live") },
    tmp,
    bin,
    packageDir,
    path: bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
  };
}
function seedProject(id, name, workspacePath, appId, ownerId, terminal) {
  return createProject({
    id,
    name,
    workspacePath,
    worktreeId: id + "-worktree",
    terminalHandle: id + "-terminal",
    appId,
    ownerId,
    allowedChatIds: [],
    defaultTarget: "dm-agent",
    targets: [
      {
        id: "dm-agent",
        label: "私聊对象",
        workspacePath,
        worktreeId: id + "-dm-worktree",
        terminalHandle: terminal,
        harness: "codex",
      },
    ],
    bootstrapStatus: "delivered",
    introductionEstablished: true,
  });
}
async function seedState(site) {
  const store = new Store(join(site.stateDir, "state.json"));
  await store.load();
  await store.transact((s) => {
    s.projects.push(
      seedProject(ids.project, "ST Project", site.workspace.selected, ids.app, ids.owner, "dm-terminal"),
      seedProject(ids.other, "ST Other", site.workspace.other, ids.otherApp, ids.otherOwner, "other-terminal"),
      seedProject(ids.live, "ST Live", site.workspace.live, ids.liveApp, ids.liveOwner, "live-terminal"),
    );
  });
  await store.drain();
  const state = JSON.parse(readFileSync(join(site.stateDir, "state.json"), "utf8"));
  return {
    projects: state.projects.map((p) => [p.id, p.status]),
    ownerPilotLedgerPresent: "ownerPilotLedger" in state,
    managedRuntimeRoutesPresent: "managedRuntimeRoutes" in state,
  };
}
async function writeSelection(site, selection) {
  const file = join(site.stateDir, "claude-routing.json");
  await writeFile(file, JSON.stringify(selection), { mode: 0o600 });
  return file;
}
const selectionFor = (profile, projects = [{ projectId: ids.project, ownerId: ids.owner, appId: ids.app, chatId: ids.chat }]) => ({
  projects,
  profile,
});
const profileFor = (claude, endpoint, overrides = {}) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable: claude.path,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract,
  endpoint,
  ...overrides,
});

// ---------------------------------------------------------------- workers
const workers = [];
async function startWorker(site, generation) {
  const child = fork(workerModule, [], {
    execPath: process.execPath,
    execArgv: [],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: site.path,
      HOME: site.home,
      TMPDIR: site.tmp,
      LANG: "en_US.UTF-8",
      ORCA_USER_DATA_PATH: site.profile,
      CINGCING_ST_ENTRY: join(site.packageDir, "main.mjs"),
      CINGCING_ST_STATE_DIR: site.stateDir,
      CINGCING_ST_ROOT: site.root,
      CINGCING_ST_GENERATION: String(generation),
    },
  });
  const logs = [];
  const record = (stream, kind) => {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (logs.length < 400) logs.push({ kind, text: line.slice(0, 600) });
      }
    });
  };
  record(child.stdout, "stdout");
  record(child.stderr, "stderr");
  const pending = new Map();
  let seq = 0;
  const rejectAll = (message) => {
    for (const p of pending.values()) p.reject(Object.assign(new Error(message), { code: "worker_exited" }));
    pending.clear();
  };
  child.on("error", () => {});
  child.on("message", (m) => {
    if (m?.kind !== "res" || !pending.has(m.id)) return;
    const p = pending.get(m.id);
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.ok) p.resolve(m.result);
    else p.reject(Object.assign(new Error(m.error?.message ?? "worker error"), { code: m.error?.code ?? null }));
  });
  const exited = once(child, "exit").then(([code, signal]) => {
    rejectAll(`ST worker generation ${generation} exited (${code ?? signal})`);
    return { code, signal };
  });
  const call = (method, params, timeoutMs = 240000) =>
    new Promise((resolvePromise, rejectPromise) => {
      if (!child.connected) {
        rejectPromise(Object.assign(new Error(`ST worker ${method}: the IPC channel is closed`), { code: "worker_exited" }));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`ST worker ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        child.send({ kind: "req", id, method, params });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        rejectPromise(error);
      }
    });
  const w = { generation, child, pid: child.pid, call, exited, logs, alive: true };
  exited.then(() => (w.alive = false));
  workers.push(w);
  return w;
}
function processTable() {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}
async function stopWorker(w) {
  if (!w.alive) return w.exited;
  try {
    await w.call("close", {}, 60000);
  } catch (error) {
    // A close the product could not confirm is the scenario's finding, not
    // the supervisor's: remembered and asserted where it matters.
    w.closeError = { message: String(error.message).slice(0, 500), code: error.code ?? null };
  }
  w.child.disconnect();
  const done = await Promise.race([w.exited, sleep(15000).then(() => null)]);
  if (done === null) w.child.kill("SIGKILL");
  return w.exited;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// A hard crash kills the worker only. The product's own children (the Claude
// CLI, the context worker) are recorded first so their departure is measured.
async function killWorker(w) {
  const children = descendants(w.pid);
  if (w.alive) w.child.kill("SIGKILL");
  await w.exited;
  return { children: children.map((c) => ({ pid: c.pid, ppid: c.ppid, command: c.command.slice(0, 160) })) };
}
// After their parent died, the children must leave on their own (stdin EOF,
// IPC disconnect). Anything still alive after the grace period is a finding
// and is then killed so the site never leaks into the user's machine.
async function reap(children, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && children.some((p) => alive(p.pid))) await sleep(50);
  const survived = children.filter((p) => alive(p.pid));
  for (const p of survived) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {}
  }
  return survived;
}
function descendants(pid, table = processTable()) {
  const out = [];
  const frontier = [pid];
  while (frontier.length) {
    const next = table.filter((p) => frontier.includes(p.ppid) && !out.includes(p));
    out.push(...next);
    frontier.length = 0;
    frontier.push(...next.map((p) => p.pid));
  }
  return out;
}
// The CLI rewrites its process title, so ps never names it; the product's own
// durable row (managed_processes, written by its process registry) is the only
// trustworthy handle for a live CLI of the site. Never a PID lookup by name.
function liveClaudePids(stateDir) {
  const file = join(stateDir, "managed-claude.sqlite");
  if (!existsSync(file)) return [];
  // The product may hold a brief write lock (a turn in flight); wait for it.
  const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
  try {
    return db
      .prepare("SELECT pid FROM managed_processes WHERE role='app-server' AND exit_receipt IS NULL ORDER BY pid")
      .all()
      .map((r) => r.pid)
      // An orphaned launch never receives an exit receipt; its pid row stays.
      .filter((pid) => alive(pid));
  } finally {
    db.close();
  }
}
async function waitFor(predicate, what, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await predicate();
    if (v) return v;
    assert.ok(Date.now() < deadline, "timed out waiting for " + what);
    await sleep(25);
  }
}

// ---------------------------------------------------------------- main
let site = null;
let model = null;
let g2 = null,
  g3 = null;
async function main() {
  if (flag("--audit")) {
    evidence.preflight = await preflight();
    evidence.result = "audit";
    return 0;
  }
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24, "node >= 24 required (node:sqlite)");
  const claude = await findClaude();
  assert.ok(claude?.qualified, "Claude Code 2.1.81 is required: " + JSON.stringify(claude));
  const productionBefore = { inventory: productionInventory(), facts: production() };
  // The tool itself, by content: the evidence names the exact supervisor and
  // worker that produced it (they may be overlaid on another lineage's tree).
  evidence.toolSha256 = {
    "scripts/claude-st/run.mjs": sha(readFileSync(fileURLToPath(import.meta.url))),
    "scripts/claude-st/worker.mjs": sha(readFileSync(workerModule)),
  };
  evidence.preflight = await preflight();
  evidence.productionBefore = {
    facts: productionBefore.facts,
    inventoryEntries: productionBefore.inventory.length,
  };

  // The ordinary package under test.
  let packageDir = value("--package") ? resolve(value("--package")) : null;
  if (!packageDir || !flag("--skip-build")) {
    const target = packageDir ?? join(await mkdtemp(join(tmpdir(), "cingcing-claude-st-package-")), "package");
    const started = Date.now();
    execFileSync(process.execPath, [join(repo, "scripts/build.mjs")], {
      cwd: repo,
      timeout: 120000,
      env: { ...process.env, CINGCING_BUILD_DIR: target },
      stdio: ["ignore", "pipe", "pipe"],
    });
    packageDir = target;
    evidence.package.built = { inMs: Date.now() - started, from: gitHead() };
  }
  for (const file of ["main.mjs", "managed-claude-routing.mjs", "context-worker.mjs", "cli.mjs"])
    assert.ok(existsSync(join(packageDir, file)), "package lacks " + file);
  evidence.package.dir = packageDir;
  evidence.package.entrySha256 = sha(readFileSync(join(packageDir, "main.mjs")));
  evidence.package.routeSha256 = sha(readFileSync(join(packageDir, "managed-claude-routing.mjs")));
  // The same validation scripts/install.mjs runs before `orca plugin install`
  // (read-only; nothing is installed into the host).
  evidence.package.orcaValidate = orcaValidate(packageDir);

  site = await createSite(packageDir);
  evidence.site = {
    root: site.root,
    stateDir: site.stateDir,
    isolatedProfile: site.profile,
    sandboxPath: site.path,
    tempDir: site.tmp,
  };
  const seeded = await seedState(site);
  evidence.site.seeded = seeded;
  assert.equal(seeded.ownerPilotLedgerPresent, false, "the ST site must not carry a pilot ledger");
  assert.equal(seeded.managedRuntimeRoutesPresent, false, "the ST site must not carry managed activations");

  // Isolated loopback model. A held reply keeps the HTTP request pending; the
  // remembered word is the most recent one the CLI's conversation holds.
  const gates = new Map();
  model = await localModel(async (body) => {
    const words = (s) => [...s.matchAll(/WORD-[0-9a-z]+/gi)].map((m) => m[0]);
    const last = body.messages.at(-1);
    const current =
      typeof last.content === "string" ? last.content : last.content.map((b) => b.text).join("");
    const held = words(current).find((w) => /^WORD-hold/i.test(w));
    if (held) await new Promise((r) => gates.set(held, r));
    const word = words(JSON.stringify(body.messages)).at(-1) ?? "none";
    return {
      type: "text",
      text: (/Return the remembered word/.test(current) ? "recalled " : "stored ") + word,
    };
  });
  evidence.model.endpoint = model.endpoint;
  assert.match(model.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);

  // The managed ledger is read directly from the site (the product's own
  // regression does the same): the ingress callback answers Feishu with the
  // protocol disposition only, so a settled turn is a ledger observation.
  const ledger = () => {
    const file = join(site.stateDir, "managed-claude.sqlite");
    const empty = { claims: [], sessions: [], turns: [], dispatches: [], deliveries: [], launches: [], launchFacts: [], processes: [], reservations: [], enrollments: [] };
    if (!existsSync(file)) return empty;
    const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    try {
      return {
        claims: rows("SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at"),
        sessions: rows(
          "SELECT id, provider, provider_session AS providerSession, capability_version AS capability, state, generation, channel_kind AS kind FROM owned_sessions ORDER BY rowid",
        ),
        // The Feishu id is messages.source_key; managed_turns.message is the
        // ledger's own conversation message id, never the Feishu id.
        turns: rows(
          `SELECT m.source_key AS messageId, t.status, t.input_seq AS seq, t.generation, t.writer_held AS writerHeld,
             t.uncertain_reason AS reason, t.session
           FROM managed_turns t JOIN messages m ON m.id=t.message ORDER BY t.input_seq`,
        ),
        // A source refused before any turn (no launch, no session) is visible
        // only here.
        dispatches: rows(
          "SELECT source_key AS messageId, launch, session, generation, epoch, code FROM managed_dispatches ORDER BY rowid",
        ),
        deliveries: rows(
          `SELECT m.source_key AS messageId, y.state, y.external_message_id AS externalId, y.blocked_code AS blockedCode, o.status AS outbox
           FROM managed_outbox o JOIN managed_turns t ON t.id=o.turn_id JOIN messages m ON m.id=t.message
           LEFT JOIN managed_deliveries y ON y.outbox_id=o.id ORDER BY o.seq`,
        ),
        launches: rows("SELECT state FROM managed_launches ORDER BY id").map((r) => r.state),
        launchFacts: rows(
          "SELECT id, enrollment, workspace, state, code, stop_receipt AS stopReceipt FROM managed_launches ORDER BY id",
        ),
        processes: rows(
          "SELECT launch, role, pid, exit_receipt AS exitReceipt FROM managed_processes ORDER BY rowid",
        ),
        // The executor's writer/lease: one reserved workspace per launch.
        reservations: rows("SELECT workspace, launch FROM managed_workspace_reservations ORDER BY rowid"),
        enrollments: rows("SELECT id, profile, workspace FROM managed_enrollments ORDER BY rowid"),
      };
    } finally {
      db.close();
    }
  };
  const settled = async (w, messageId) => {
    const l = ledger();
    const turn = l.turns.find((t) => t.messageId === messageId);
    const dispatch = l.dispatches.find((d) => d.messageId === messageId);
    const delivery = l.deliveries.filter((d) => d.messageId === messageId).at(-1);
    return {
      turn: turn?.status ?? null,
      reason: turn?.reason ?? null,
      seq: turn?.seq ?? null,
      session: turn?.session ?? null,
      code: dispatch?.code ?? null,
      delivery: delivery?.state ?? "none",
      externalId: delivery?.externalId ?? null,
    };
  };

  const receive = async (w, messageId, text, overrides = {}) => {
    const disposition = await w.call("receive", {
      messageId,
      text,
      app: ids.app,
      actor: ids.owner,
      chat: ids.chat,
      eventId: "evt_" + messageId,
      ...overrides,
    });
    (evidence.dispositions ??= []).push({ generation: w.generation, messageId, text, disposition });
    return disposition;
  };
  const outbound = (w) => w.call("outbound");
  // A scenario records its observation into `record` before it asserts, so a
  // failed assertion still leaves the facts in the evidence.
  const scenario = async (name, fn) => {
    const started = Date.now();
    const record = (evidence.scenarios[name] = {});
    // A worker this scenario started and did not stop itself is reclaimed
    // when the scenario fails: a failed run must not leave a supervisor
    // worker on the machine, and the hygiene check stays a statement about
    // the product alone.
    const firstWorker = workers.length;
    let failed = false;
    try {
      const facts = await fn(record);
      Object.assign(record, { ok: true, inMs: Date.now() - started, ...(facts ?? {}) });
      console.log("ok   ", name, "(" + (Date.now() - started) + "ms)");
    } catch (error) {
      failed = true;
      Object.assign(record, {
        ok: false,
        inMs: Date.now() - started,
        error: { message: String(error?.message ?? error).slice(0, 2000), code: error?.code ?? null },
      });
      evidence.failures.push(name);
      console.log("FAIL ", name, "-", String(error?.message ?? error).split("\n")[0]);
    }
    if (failed) for (const w of workers.slice(firstWorker)) if (w.alive) await stopWorker(w);
    // Evidence survives a later supervisor fault.
    evidence.workerLogs = workers.flatMap((w) => w.logs.map((l) => ({ generation: w.generation, ...l })));
    writeEvidence();
  };

  // ---- entry gates: each refusal is an activation fact of the normal entry.
  const gate = async (name, selection, expected) => {
    await writeSelection(site, selection);
    const w = await startWorker(site, "gate-" + name);
    let error = null;
    try {
      await w.call("activate", {}, 60000);
    } catch (e) {
      error = { message: String(e.message).slice(0, 500), code: e.code ?? null };
    }
    const result = await killWorker(w);
    result.survived = await reap(result.children);
    assert.deepEqual(result.survived, [], "a refused activation left a child behind");
    assert.ok(error, "activation was expected to refuse: " + name);
    if (expected.code) assert.equal(error.code, expected.code, error.message);
    if (expected.message) assert.match(error.message, expected.message);
    return {
      refusal: error,
      worker: result,
      ledgerOpened: existsSync(join(site.stateDir, "managed-claude.sqlite")),
      lockLeft: existsSync(join(site.stateDir, "worker.lock")),
    };
  };
  await scenario("gate: a live profile outside the reviewed gateway and model is invalid_options", () =>
    gate(
      "live-profile",
      selectionFor(profileFor(claude, undefined, { mode: "live" })),
      { code: "invalid_options" },
    ),
  );
  // A live profile FOR the reviewed gateway composes at this entry (the live
  // scenarios below); a live profile for a model the gateway did not review is
  // refused the same way as one outside the gateway.
  await scenario("gate: a live profile for the reviewed gateway but an unreviewed model is invalid_options", () =>
    gate(
      "live-unreviewed-model",
      selectionFor(profileFor(claude, "https://open.bigmodel.cn/api/anthropic", { mode: "live", model: "glm-4.6" })),
      { code: "invalid_options" },
    ),
  );
  await scenario("gate: a fixture profile with a non-loopback endpoint is invalid_options", () =>
    gate(
      "fixture-non-loopback",
      selectionFor(profileFor(claude, "https://open.bigmodel.cn/api/anthropic")),
      { code: "invalid_options" },
    ),
  );
  await scenario("gate: a binding whose owner differs from the project is refused", () =>
    gate(
      "owner-mismatch",
      selectionFor(profileFor(claude, model.endpoint), [
        { projectId: ids.project, ownerId: ids.otherOwner, appId: ids.app, chatId: ids.chat },
      ]),
      { message: /binding does not match/ },
    ),
  );

  // ---- the ordinary enablement: selection file, then the first generation.
  await writeSelection(site, selectionFor(profileFor(claude, model.endpoint)));
  evidence.site.selectionMode = (statSync(join(site.stateDir, "claude-routing.json")).mode & 0o777).toString(8);
  assert.equal(evidence.site.selectionMode, "600");

  const g1 = await startWorker(site, 1);
  await scenario("activation: the normal packaged entry composes the route from the state-directory selection", async () => {
    const r = await g1.call("activate", {}, 60000);
    return {
      pid: r.pid,
      facts: await g1.call("facts"),
      projects: await g1.call("projects"),
      ledgerOpened: existsSync(join(site.stateDir, "managed-claude.sqlite")),
      selectionFile: existsSync(join(site.stateDir, "claude-routing.json")),
    };
  });

  await scenario("two turns: one owned session, only the new question on the wire, receipts in order", async () => {
    const first = await receive(g1, "om_st_1", "Remember WORD-st1. Reply OK.");
    assert.equal(first.status, "received");
    // The receipt is durable before the turn runs; wait for the turn and its
    // delivery instead of reading the ledger once.
    const s1 = await waitFor(
      async () => {
        const s = await settled(g1, "om_st_1");
        return s.turn === "completed" && s.delivery === "sent" ? s : null;
      },
      "om_st_1 completed and its receipt sent",
    );
    assert.equal(s1.turn, "completed");
    assert.equal(s1.delivery, "sent");
    const second = await receive(g1, "om_st_2", "Return the remembered word.");
    assert.equal(second.status, "received");
    const s2 = await waitFor(
      async () => {
        const s = await settled(g1, "om_st_2");
        return s.turn === "completed" && s.delivery === "sent" ? s : null;
      },
      "om_st_2 completed and its receipt sent",
    );
    assert.equal(s2.turn, "completed");
    assert.equal(s2.delivery, "sent");
    const out = await outbound(g1);
    assert.deepEqual(
      out.map((o) => [o.appId, o.receiveIdType, o.receiveId, o.text]),
      [
        [ids.app, "chat_id", ids.chat, "stored WORD-st1"],
        [ids.app, "chat_id", ids.chat, "recalled WORD-st1"],
      ],
    );
    // Only the new question is applied on the wire; the CLI's own context
    // reminder on the first turn is the only addition.
    assert.equal(model.requests.length, 2);
    const text = (r) => {
      const last = r.messages.at(-1).content;
      return Array.isArray(last) ? last.map((b) => b.text).join("") : last;
    };
    assert.ok(text(model.requests[0]).endsWith("Remember WORD-st1. Reply OK."));
    assert.equal(text(model.requests[1]), "Return the remembered word.");
    assert.equal(model.requests[0].system.at(-1).text, contract);
    const l = ledger();
    assert.deepEqual(l.claims, [
      { project: ids.project, messageId: "om_st_1" },
      { project: ids.project, messageId: "om_st_2" },
    ]);
    assert.equal(l.sessions.length, 1);
    assert.equal(l.sessions[0].provider, "claude");
    assert.equal(l.sessions[0].capability, "claude-2.1.81-stream-json-v1");
    assert.equal(l.sessions[0].kind, "private");
    assert.deepEqual(
      l.turns.map((t) => [t.messageId, t.status, t.seq]),
      [["om_st_1", "completed", 1], ["om_st_2", "completed", 2]],
    );
    assert.deepEqual(
      l.deliveries.map((d) => [d.messageId, d.state, d.externalId]),
      [["om_st_1", "sent", "om_out_1_1"], ["om_st_2", "sent", "om_out_1_2"]],
    );
    assert.deepEqual(l.launches, ["active"]);
    assert.equal((await g1.call("terminal")).length, 0);
    // One live CLI, and it is the worker's own child (the product's registry row).
    const cli = liveClaudePids(site.stateDir);
    assert.equal(cli.length, 1, "one live Claude CLI expected: " + JSON.stringify(cli));
    assert.equal(processTable().find((p) => p.pid === cli[0])?.ppid, g1.pid);
    return {
      first,
      second,
      outbound: out.length,
      modelRequests: model.requests.length,
      secondRequestMessages: model.requests[1].messages.length,
      session: l.sessions[0],
      turns: l.turns.map((t) => [t.messageId, t.status]),
      receipts: l.deliveries.map((d) => [d.externalId, d.state]),
      claudePid: cli[0],
      claudeCommand: processTable().find((p) => p.pid === cli[0])?.command.slice(0, 160),
    };
  });

  await scenario("duplicate: a redelivered source is claimed once and never answered twice", async () => {
    const again = await receive(g1, "om_st_1", "Remember WORD-st1. Reply OK.", { eventId: "evt_again" });
    assert.equal(again.status, "duplicate");
    const l = ledger();
    assert.equal(l.claims.length, 2);
    assert.equal(l.turns.length, 2);
    assert.equal((await outbound(g1)).length, 2);
    assert.equal(model.requests.length, 2);
    return { disposition: again };
  });

  await scenario("wrong sender: a non-owner source in the bound chat is ignored", async () => {
    const r = await receive(g1, "om_st_3", "Remember WORD-st3. Reply OK.", { actor: ids.otherOwner });
    assert.equal(r.status, "ignored");
    assert.equal(ledger().claims.length, 2);
    assert.equal((await outbound(g1)).length, 2);
    assert.equal(model.requests.length, 2);
    assert.equal((await g1.call("terminal")).length, 0);
    return { disposition: r };
  });

  await scenario("wrong chat: the owner's source from another chat stays on the ordinary path", async () => {
    const r = await receive(g1, "om_st_4", "ordinary from another chat", { chat: "oc_st_other_chat" });
    const terminal = await g1.call("terminal");
    // Not a managed turn: the ledger, the model and the outbox are unchanged;
    // the pinned binding claims only its own chat.
    assert.equal(ledger().claims.length, 2);
    assert.equal((await outbound(g1)).length, 2);
    assert.equal(model.requests.length, 2);
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].terminal, "dm-terminal");
    assert.match(terminal[0].text, /"text":"ordinary from another chat"/);
    return { disposition: r, ordinaryTerminalInputs: terminal.map((t) => t.terminal) };
  });

  await scenario("other project: a project outside the selection keeps the ordinary path", async () => {
    const r = await receive(g1, "om_st_5", "ordinary private request", {
      app: ids.otherApp,
      actor: ids.otherOwner,
      chat: ids.otherChat,
    });
    const terminal = await g1.call("terminal");
    assert.equal(terminal.length, 2);
    assert.equal(terminal[1].terminal, "other-terminal");
    assert.match(terminal[1].text, /"text":"ordinary private request"/);
    assert.equal((await outbound(g1)).length, 2);
    assert.equal(model.requests.length, 2);
    assert.equal(ledger().claims.length, 2);
    return { disposition: r, ordinaryTerminalInputs: terminal.map((t) => t.terminal) };
  });

  await scenario("unknown send: a reply without a receipt is uncertain and is never re-sent", async () => {
    await g1.call("armSendFailure", { count: 1 });
    const r = await receive(g1, "om_st_6", "Remember WORD-st6. Reply OK.");
    assert.equal(r.status, "received");
    const s6 = await waitFor(
      async () => {
        const s = await settled(g1, "om_st_6");
        return s.turn === "completed" && s.delivery === "uncertain" ? s : null;
      },
      "om_st_6 completed with an uncertain receipt",
    );
    assert.equal(s6.turn, "completed");
    assert.equal(s6.delivery, "uncertain");
    assert.equal(s6.externalId, null);
    const out = await outbound(g1);
    assert.equal(out.filter((o) => o.text === "stored WORD-st6").length, 1);
    const next = await receive(g1, "om_st_7", "Return the remembered word.");
    assert.equal(next.status, "received");
    const s7 = await waitFor(
      async () => {
        const s = await settled(g1, "om_st_7");
        return s.turn === "completed" && s.delivery === "sent" ? s : null;
      },
      "om_st_7 completed and its receipt sent",
    );
    assert.equal(s7.turn, "completed");
    assert.equal(s7.delivery, "sent");
    const out2 = await outbound(g1);
    assert.equal(out2.filter((o) => o.text === "stored WORD-st6").length, 1, "uncertain reply re-sent");
    assert.deepEqual(
      out2.slice(2).map((o) => o.text),
      ["stored WORD-st6", "recalled WORD-st6"],
    );
    const l = ledger();
    assert.deepEqual(
      l.deliveries.map((d) => [d.messageId, d.state]),
      [["om_st_1", "sent"], ["om_st_2", "sent"], ["om_st_6", "uncertain"], ["om_st_7", "sent"]],
    );
    return { disposition: r, next, outboundAttempts: out2.length, deliveries: l.deliveries.map((d) => [d.messageId, d.state]) };
  });

  await scenario("disconnect: the CLI dying mid-turn is an unknown outcome with no reply and no reuse", async (record) => {
    const requests = model.requests.length;
    const before = (await outbound(g1)).length;
    const pending = receive(g1, "om_st_8", "Remember WORD-hold8. Reply OK.");
    pending.catch(() => {});
    await waitFor(async () => gates.has("WORD-hold8"), "the held model request");
    const cli = liveClaudePids(site.stateDir);
    const pid = cli[0];
    const tree = descendants(g1.pid).map((p) => ({ pid: p.pid, ppid: p.ppid, command: p.command.slice(0, 160) }));
    try {
      assert.equal(model.requests.length, requests + 1);
      assert.equal(cli.length, 1, "one live Claude CLI expected: " + JSON.stringify(cli));
      assert.equal(tree.some((p) => p.pid === pid), true, "the recorded CLI is not below the worker");
      process.kill(pid, "SIGKILL");
      const r = await pending;
      assert.equal(r.status, "received");
      // Wait for the killed turn's terminal settlement, not a single read.
      const s8 = await waitFor(
        async () => {
          const s = await settled(g1, "om_st_8");
          return ["failed", "interrupted", "uncertain"].includes(s.turn) && s.delivery === "none" ? s : null;
        },
        "om_st_8 settled to a terminal non-completed turn with no receipt",
      );
      assert.notEqual(s8.turn, "completed");
      assert.equal(s8.delivery, "none");
      assert.equal((await outbound(g1)).length, before);
      await waitFor(async () => !alive(pid), "the killed CLI");
      // The next source is still claimed and attributed, but the session is no
      // longer trusted: no frame, no reply, never the ordinary path.
      const later = await receive(g1, "om_st_9", "Return the remembered word.");
      assert.equal(later.status, "received");
      const s9 = await waitFor(
        async () => {
          const s = await settled(g1, "om_st_9");
          return (s.code === "session_conflict" && s.turn === null) ||
            ["failed", "interrupted", "uncertain"].includes(s.turn)
            ? s
            : null;
        },
        "om_st_9 settled: refused by the dead session or a terminal non-completed turn",
      );
      const l = ledger();
      const facts = {
        disposition: r,
        later,
        killedPid: pid,
        processTree: tree,
        interrupted: s8,
        next: s9,
        outboundAfter: (await outbound(g1)).length - before,
        modelRequests: model.requests.length - requests,
        claims: l.claims.map((c) => c.messageId),
        turns: l.turns.map((t) => [t.messageId, t.status, t.reason]),
        dispatches: l.dispatches.map((d) => [d.messageId, d.code]),
      };
      Object.assign(record, facts);
      assert.equal(s9.delivery, "none");
      assert.notEqual(s9.turn, "completed");
      assert.equal(facts.outboundAfter, 0);
      assert.equal(facts.modelRequests, 1, "a later source reached the model on the dead session");
      assert.deepEqual(facts.claims, ["om_st_1", "om_st_2", "om_st_6", "om_st_7", "om_st_8", "om_st_9"]);
      return facts;
    } finally {
      // A failed drill must not leave a held request or a live CLI behind.
      const release = gates.get("WORD-hold8");
      if (release) release();
      gates.delete("WORD-hold8");
      if (pid && alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });

  // ---- graceful restart of the worker generation, same site and selection.
  g2 = await startWorker(site, 2);
  await scenario("graceful restart: old sources stay claimed, a new source opens a new owned session", async (record) => {
    // Facts first, assertions after: a failure still leaves the observation.
    const outBefore = (await outbound(g1)).length;
    const healthBeforeRestart = await g1.call("health");
    const stopped = await stopWorker(g1);
    await waitFor(async () => !alive(g1.pid), "g1 exit");
    const closed = ledger();
    const lockAfterClose = existsSync(join(site.stateDir, "worker.lock"));
    await g2.call("activate", {}, 60000);
    const old1 = await receive(g2, "om_st_1", "Remember WORD-st1. Reply OK.", { eventId: "evt_after_restart" });
    const old8 = await receive(g2, "om_st_8", "Remember WORD-hold8. Reply OK.", { eventId: "evt_after_restart" });
    const fresh = await receive(g2, "om_st_10", "Remember WORD-st10. Reply OK.");
    await waitFor(
      async () => {
        const s = await settled(g2, "om_st_10");
        return s.turn === "completed" && s.delivery === "sent";
      },
      "om_st_10 completed and its receipt sent",
    );
    const out = await outbound(g2);
    const l = ledger();
    const facts = {
      exit: stopped,
      closedLaunches: closed.launches,
      lockAfterClose,
      old1,
      old8,
      fresh,
      outboundBeforeRestart: outBefore,
      outboundAfterRestart: out.map((o) => o.text),
      deliveries: l.deliveries.map((d) => [d.messageId, d.state, d.blockedCode]),
      dispatches: l.dispatches.map((d) => [d.messageId, d.code]),
      sessions: l.sessions.map((s) => [s.generation, s.state]),
      launchesAfterRestart: l.launches,
      health: await g2.call("health"),
      healthBeforeRestart,
      lifecycle: await g2.call("lifecycle"),
    };
    Object.assign(record, facts);
    assert.ok(closed.launches.every((s) => s === "stopped"), JSON.stringify(closed.launches));
    assert.equal(lockAfterClose, false, "lock left after a graceful close");
    assert.equal(old1.status, "duplicate");
    assert.equal(old8.status, "duplicate");
    assert.equal(fresh.status, "received");
    assert.deepEqual(facts.outboundAfterRestart, ["stored WORD-st10"]);
    assert.deepEqual(facts.deliveries.at(-1), ["om_st_10", "sent", null]);
    assert.equal(l.deliveries.at(-1).externalId, "om_out_2_1");
    assert.equal(l.sessions.length, 2, JSON.stringify(l.sessions));
    assert.notEqual(l.sessions[0].providerSession, l.sessions[1].providerSession);
    assert.deepEqual(l.claims.map((c) => c.messageId), [
      "om_st_1", "om_st_2", "om_st_6", "om_st_7", "om_st_8", "om_st_9", "om_st_10",
    ]);
    assert.equal(l.sessions[0].state, "released");
    return facts;
  });

  // ---- hard crash while a turn is in flight at the provider. The product's
  // durable decision (managed-process-registry): a launch the new generation
  // did not spawn is never adopted and no stop is attempted at recovery, so it
  // stays active with its in-flight turn; nothing is re-delivered, and a new
  // source is refused workspace_busy instead of reusing that workspace.
  await scenario("hard crash: the worker is killed mid-turn; recovery never re-delivers and keeps the crashed launch and workspace occupied", async (record) => {
    const requests = model.requests.length;
    const pending = receive(g2, "om_st_11", "Remember WORD-hold11. Reply OK.");
    pending.catch(() => {});
    await waitFor(async () => gates.has("WORD-hold11"), "the held model request");
    assert.equal(model.requests.length, requests + 1);
    const kill = await killWorker(g2);
    // Answer the held request so the orphaned CLI sees stdin EOF and the
    // context worker its IPC disconnect; they must leave on their own.
    for (const release of gates.values()) release();
    gates.clear();
    kill.survived = await reap(kill.children);
    g3 = await startWorker(site, 3);
    await g3.call("activate", {}, 60000);
    const again = await receive(g3, "om_st_11", "Remember WORD-hold11. Reply OK.", { eventId: "evt_after_crash" });
    const fresh = await receive(g3, "om_st_12", "Remember WORD-st12. Reply OK.");
    // The refusal lands in the dispatch row after the durable receipt; wait
    // for it instead of a single read.
    await waitFor(
      async () => {
        const s = await settled(g3, "om_st_12");
        return s.code === "workspace_busy" && s.turn === null;
      },
      "om_st_12 refused with workspace_busy and no turn",
    );
    const out = await outbound(g3);
    const l = ledger();
    const crashed = l.turns.find((t) => t.messageId === "om_st_11");
    const crashedDispatch = l.dispatches.find((d) => d.messageId === "om_st_11");
    const launch = l.launchFacts.find((f) => f.id === crashedDispatch?.launch) ?? null;
    const process = l.processes.find((p) => p.launch === launch?.id) ?? null;
    const facts = {
      killed: kill,
      crashedProcessPid: process?.pid ?? null,
      again,
      fresh,
      refused: await settled(g3, "om_st_12"),
      outboundAfterCrash: out.map((o) => o.text),
      modelRequests: model.requests.length - requests,
      crashedTurn: crashed ?? null,
      turns: l.turns.map((t) => [t.messageId, t.status, t.writerHeld, t.reason]),
      dispatches: l.dispatches.map((d) => [d.messageId, d.code]),
      sessions: l.sessions.map((s) => [s.generation, s.state]),
      launches: l.launchFacts,
      processes: l.processes,
      health: await g3.call("health"),
    };
    Object.assign(record, facts);
    assert.deepEqual(kill.survived, [], "a child of the crashed worker survived on its own");
    assert.equal(again.status, "duplicate");
    assert.equal(fresh.status, "received");
    assert.equal(facts.refused.turn, null, "a refused source must not open a turn");
    assert.equal(facts.refused.delivery, "none");
    assert.equal(facts.refused.code, "workspace_busy");
    assert.deepEqual(facts.outboundAfterCrash, []);
    assert.equal(facts.modelRequests, 1, "the crashed turn or the refused source reached the model");
    assert.ok(crashed, "the crashed turn is not in the ledger");
    assert.deepEqual([crashed.status, crashed.writerHeld, crashed.reason], ["submitting", 1, null], JSON.stringify(crashed));
    // Recovery neither adopts nor frees the launch: no stop was attempted yet,
    // so the dead CLI's row carries no exit receipt and the launch stays active.
    assert.ok(launch && process, "the crashed launch is not in the ledger");
    assert.deepEqual([launch.state, launch.code, launch.stopReceipt], ["active", null, null], JSON.stringify(launch));
    assert.ok(kill.children.some((c) => c.pid === process.pid), "the crashed launch's pid was not a child of the killed worker");
    assert.equal(process.exitReceipt, null);
    assert.equal(alive(process.pid), false, "the crashed CLI is still alive");
    assert.equal(l.sessions.find((s) => s.id === crashed.session)?.state ?? "missing", "active");
    assert.deepEqual(l.launches.filter((s) => s === "active"), ["active"], JSON.stringify(l.launches));
    assert.deepEqual(l.claims.map((c) => c.messageId), [
      "om_st_1", "om_st_2", "om_st_6", "om_st_7", "om_st_8", "om_st_9", "om_st_10", "om_st_11", "om_st_12",
    ]);
    return facts;
  });

  await scenario("close: a graceful close stops its launch with exit receipts; the crashed launch is recorded orphaned, never adopted", async (record) => {
    if (!g3) assert.fail("no live generation to close");
    const exit = await stopWorker(g3);
    await waitFor(async () => !alive(g3.pid), "g3 exit");
    const l = ledger();
    const stopped = l.launchFacts.find((f) => f.state === "stopped") ?? null;
    const orphan = l.launchFacts.find((f) => f.state === "orphaned") ?? null;
    const facts = {
      exit,
      launches: l.launchFacts,
      processes: l.processes,
      lockAfterClose: existsSync(join(site.stateDir, "worker.lock")),
      unconfirmedLog: g3.logs.filter((x) => x.text.includes("后台关闭未全部完成")).map((x) => x.text),
    };
    Object.assign(record, facts);
    // g3 opened no launch (its only source was refused workspace_busy). Launch
    // ids are random, so the row order is arbitrary: decide by state.
    assert.equal(l.launchFacts.length, 2, JSON.stringify(l.launchFacts));
    assert.ok(stopped && typeof stopped.stopReceipt === "string", JSON.stringify(stopped));
    assert.equal(typeof l.processes.find((p) => p.launch === stopped.id)?.exitReceipt, "string");
    // The stop the product cannot confirm (it never spawned that CLI) stays
    // visibly orphaned: no stop receipt, no exit receipt, the workspace is
    // never freed by the close.
    assert.ok(orphan, JSON.stringify(l.launchFacts));
    assert.deepEqual([orphan.code, orphan.stopReceipt], ["close_unconfirmed", null], JSON.stringify(orphan));
    const orphanProcess = l.processes.find((p) => p.launch === orphan.id);
    assert.ok(orphanProcess, "the orphaned launch has no process row");
    assert.equal(orphanProcess.exitReceipt, null);
    assert.equal(facts.lockAfterClose, false, "lock left after a graceful close");
    assert.ok(facts.unconfirmedLog.length >= 1, "the close did not report the unconfirmed stop");
    for (const p of l.processes) assert.equal(alive(p.pid), false, "a recorded process is still alive: " + p.pid);
    return facts;
  });

  // ---- live profile on the reviewed gateway. The executable is the test-local
  // stand-in (test/fixtures/claude-env-probe.mjs over the scripted stream): it
  // records non-secret facts about the environment the adapter handed it and
  // never opens a network connection, so nothing here reaches the gateway. The
  // credential is a synthetic value the worker's host stub hands out only under
  // the exact project-bound reference, and only once the supervisor restores it.
  const standIn = join(repo, "test/fixtures/claude-env-probe.mjs");
  assert.ok(existsSync(standIn), "the test-local Claude stand-in is missing: " + standIn);
  const liveRef = `claude:${ids.live}:claude-live-standin`;
  const liveValue = "st-synthetic-live-credential";
  const liveTarget = { app: ids.liveApp, actor: ids.liveOwner, chat: ids.liveChat };
  const liveProfile = profileFor(claude, "https://open.bigmodel.cn/api/anthropic", {
    id: "claude-live-standin",
    mode: "live",
    model: "glm-5.4",
    executable: standIn,
  });
  evidence.live = {
    project: { id: ids.live, binding: { ownerId: ids.liveOwner, appId: ids.liveApp, chatId: ids.liveChat } },
    profile: {
      id: liveProfile.id,
      mode: liveProfile.mode,
      model: liveProfile.model,
      endpoint: liveProfile.endpoint,
      executable: "test/fixtures/claude-env-probe.mjs",
      sha256: sha(readFileSync(standIn)),
    },
    credential: { ref: liveRef, synthetic: true, valueBytes: Buffer.byteLength(liveValue), valueSha256: sha(liveValue) },
  };
  // The launch workspace is the live project's (real) path; the stand-in
  // writes its non-secret record there, one per phase.
  const launchWorkspace = await realpath(site.workspace.live);
  const probeRecord = async (phase) => {
    try {
      return JSON.parse(await readFile(join(launchWorkspace, `.claude-env-probe-${phase}.json`), "utf8"));
    } catch {
      return null;
    }
  };
  const claudeAsks = async (w) => (await w.call("secretAsks")).filter((k) => k.startsWith("claude:"));
  const receiveLive = (w, messageId, text, overrides = {}) =>
    receive(w, messageId, text, { ...liveTarget, ...overrides });
  const launchIds = () => new Set(ledger().launchFacts.map((f) => f.id));
  const liveLaunchIds = new Set();
  // Launches this observation added. A refused source's rows settle in order
  // (the dispatch, then the launch's release): with `settling`, wait for the
  // expected count and until none is still in flight; otherwise (a launch
  // meant to run) wait for the count only. The assertions read what remained.
  const addedLaunches = async (before, expected, settling = true) => {
    const deadline = Date.now() + 10000;
    let added = ledger().launchFacts.filter((f) => !before.has(f.id));
    while (
      (added.length < expected || (settling && added.some((f) => f.state === "active" && f.code === null))) &&
      Date.now() < deadline
    ) {
      await sleep(25);
      added = ledger().launchFacts.filter((f) => !before.has(f.id));
    }
    for (const f of added) liveLaunchIds.add(f.id);
    return added;
  };
  // The live workspace's writer/lease only: the fixture section's crashed
  // launch keeps its own reservation on purpose (never adopted, never freed).
  const liveReservations = (l) => l.reservations.filter((r) => r.workspace === launchWorkspace);
  const activationError = async (w) => {
    try {
      await w.call("activate", {}, 60000);
      return null;
    } catch (error) {
      return { message: String(error.message).slice(0, 500), code: error.code ?? null };
    }
  };
  const closedRoute = async (w) => {
    const exit = await stopWorker(w);
    await waitFor(async () => !alive(w.pid), w.generation + " exit");
    const l = ledger();
    return {
      exit,
      closeError: w.closeError ?? null,
      lockAfterClose: existsSync(join(site.stateDir, "worker.lock")),
      launches: l.launchFacts.filter((f) => liveLaunchIds.has(f.id)),
      processes: l.processes.filter((p) => liveLaunchIds.has(p.launch)),
      reservations: liveReservations(l),
      reservationsElsewhere: l.reservations.length - liveReservations(l).length,
      liveClaudePids: liveClaudePids(site.stateDir),
      unconfirmedLog: w.logs.filter((x) => x.text.includes("后台关闭未全部完成")).map((x) => x.text),
    };
  };
  await rm(join(launchWorkspace, ".claude-env-probe-version.json"), { force: true });
  await rm(join(launchWorkspace, ".claude-env-probe-session.json"), { force: true });
  await writeSelection(
    site,
    selectionFor(liveProfile, [
      { projectId: ids.live, ownerId: ids.liveOwner, appId: ids.liveApp, chatId: ids.liveChat },
    ]),
  );
  const live1 = await startWorker(site, "live-1");

  await scenario("live activation: a live profile for the reviewed gateway composes at the ordinary entry; nothing is launched and no credential is read before the first source", async (record) => {
    const before = launchIds();
    const requests = model.requests.length;
    const error = await activationError(live1);
    const facts = {
      activationError: error,
      asks: await live1.call("secretAsks"),
      credentialAsks: await claudeAsks(live1),
      launches: ledger().launchFacts.filter((f) => !before.has(f.id)),
      probeVersion: await probeRecord("version"),
      probeSession: await probeRecord("session"),
      standInChildren: descendants(live1.pid).filter((p) => p.command.includes("claude-env-probe")).length,
      modelRequests: model.requests.length - requests,
      ledgerOpened: existsSync(join(site.stateDir, "managed-claude.sqlite")),
    };
    Object.assign(record, facts);
    assert.equal(error, null, JSON.stringify(error));
    assert.deepEqual(facts.credentialAsks, [], "a credential was read before the first source");
    assert.deepEqual(facts.launches, []);
    assert.equal(facts.probeVersion, null, "the build probe ran before the first source");
    assert.equal(facts.probeSession, null);
    assert.equal(facts.standInChildren, 0);
    assert.equal(facts.modelRequests, 0);
    assert.equal(facts.ledgerOpened, true);
    return facts;
  });

  await scenario("live missing credential: a source settles waiting_credentials with its launch released before anything starts (no writer, no child, no model request, no outbound); each further source is one more released launch and one more read", async (record) => {
    const before = launchIds();
    const requests = model.requests.length;
    const sessionsBefore = ledger().sessions.length;
    const first = await receiveLive(live1, "om_live_1", "Remember WORD-e1a1. Reply OK.");
    const firstSettled = await waitFor(
      async () => {
        const s = await settled(live1, "om_live_1");
        return s.code !== null && s.turn === null && s.delivery === "none" ? s : null;
      },
      "the first source to settle waiting_credentials",
    );
    // The credential is still missing: the next source is refused on its own.
    const second = await receiveLive(live1, "om_live_2", "Remember WORD-e2a2. Reply OK.");
    const secondSettled = await waitFor(
      async () => {
        const s = await settled(live1, "om_live_2");
        return s.code !== null && s.turn === null && s.delivery === "none" ? s : null;
      },
      "the second source to settle waiting_credentials",
    );
    const added = await addedLaunches(before, 2);
    const l = ledger();
    const facts = {
      first,
      second,
      firstSettled,
      secondSettled,
      credentialAsks: await claudeAsks(live1),
      dispatches: l.dispatches.filter((d) => d.messageId.startsWith("om_live_")),
      launches: added,
      reservations: liveReservations(l),
      processes: l.processes.filter((p) => liveLaunchIds.has(p.launch)),
      newSessions: l.sessions.slice(sessionsBefore),
      probeVersion: await probeRecord("version"),
      probeSession: await probeRecord("session"),
      outbound: (await outbound(live1)).length,
      terminal: (await live1.call("terminal")).length,
      modelRequests: model.requests.length - requests,
      turns: l.turns.filter((t) => t.messageId.startsWith("om_live_")),
      standInChildren: descendants(live1.pid).filter((p) => p.command.includes("claude-env-probe")).length,
    };
    Object.assign(record, facts);
    assert.deepEqual([first.status, second.status], ["received", "received"]);
    assert.deepEqual(
      [facts.firstSettled.turn, facts.firstSettled.delivery, facts.firstSettled.code],
      [null, "none", "waiting_credentials"],
    );
    assert.deepEqual(
      [facts.secondSettled.turn, facts.secondSettled.delivery, facts.secondSettled.code],
      [null, "none", "waiting_credentials"],
    );
    // A dispatch that never reached a session stays unbound (launch, session,
    // generation, epoch NULL); its launch is visible by the enrollment and the
    // workspace alone. Released, not orphaned: stopped without a code, with a
    // stop receipt, one launch per source (the enrollment's launch slot was
    // free again for the next one).
    assert.deepEqual(
      facts.dispatches.map((d) => [d.messageId, d.code, d.launch, d.session, d.generation, d.epoch]),
      [
        ["om_live_1", "waiting_credentials", null, null, null, null],
        ["om_live_2", "waiting_credentials", null, null, null, null],
      ],
    );
    assert.equal(added.length, 2, JSON.stringify(added));
    assert.equal(new Set(added.map((f) => f.enrollment)).size, 1, JSON.stringify(added));
    for (const f of added) {
      assert.equal(f.workspace, launchWorkspace, JSON.stringify(f));
      assert.deepEqual([f.state, f.code], ["stopped", null], JSON.stringify(f));
      assert.equal(typeof f.stopReceipt, "string", JSON.stringify(f));
    }
    assert.equal(new Set(added.map((f) => f.stopReceipt)).size, 2, JSON.stringify(added));
    assert.deepEqual(facts.reservations, [], "a refused launch kept its workspace reservation");
    assert.deepEqual(facts.processes, [], "a refused launch registered a process");
    assert.deepEqual(facts.newSessions, [], "a refused launch opened a session");
    assert.deepEqual(facts.turns, []);
    assert.deepEqual(facts.credentialAsks, [liveRef, liveRef], "one read per source, for the project-bound reference only");
    assert.equal(facts.probeSession, null, "a session child started");
    assert.deepEqual(
      [facts.probeVersion?.baseUrl, facts.probeVersion?.authTokenSha256, facts.probeVersion?.apiKey],
      [null, null, null],
      "the build probe saw more than the PATH",
    );
    assert.equal(facts.outbound, 0);
    assert.equal(facts.terminal, 0);
    assert.equal(facts.modelRequests, 0);
    assert.equal(facts.standInChildren, 0);
    return facts;
  });

  let liveSession = null;
  await scenario("live credential restored: the refused source is not replayed, only a new source launches a new owned session, and the credential reaches the child's environment alone", async (record) => {
    await live1.call("restoreCredential", { ref: liveRef, value: liveValue });
    const before = launchIds();
    const requests = model.requests.length;
    const dispatchesBefore = ledger().dispatches.length;
    const asksBefore = (await claudeAsks(live1)).length;
    const replay = await receiveLive(live1, "om_live_1", "Remember WORD-e1a1. Reply OK.", { eventId: "evt_live_replay" });
    const fresh = await receiveLive(live1, "om_live_3", "Remember WORD-e3b3. Reply OK.");
    const s3 = await waitFor(
      async () => {
        const s = await settled(live1, "om_live_3");
        return s.turn === "completed" && s.delivery === "sent" ? s : null;
      },
      "om_live_3 completed and its receipt sent",
    );
    // A second turn keeps the owned session: no second launch, no second read.
    const again = await receiveLive(live1, "om_live_4", "Return the remembered word.");
    const s4 = await waitFor(
      async () => {
        const s = await settled(live1, "om_live_4");
        return s.turn === "completed" && s.delivery === "sent" && s.session === s3.session ? s : null;
      },
      "om_live_4 completed on the same owned session with its receipt sent",
    );
    const added = await addedLaunches(before, 1, false);
    const l = ledger();
    const cli = liveClaudePids(site.stateDir);
    const session = await probeRecord("session");
    const facts = {
      replay,
      fresh,
      again,
      freshSettled: s3,
      againSettled: s4,
      newDispatches: l.dispatches.length - dispatchesBefore,
      credentialAsks: (await claudeAsks(live1)).slice(asksBefore),
      launches: added,
      processes: l.processes.filter((p) => added.some((f) => f.id === p.launch)),
      outbound: (await outbound(live1)).map((o) => [o.receiveIdType, o.receiveId, o.text]),
      liveClaudePids: cli,
      standInChildBelowWorker: cli.length === 1 && processTable().find((p) => p.pid === cli[0])?.ppid === live1.pid,
      probeSession: session,
      modelRequests: model.requests.length - requests,
      valueInWorkerLogs: JSON.stringify(live1.logs).includes(liveValue),
      valueInDispositions: JSON.stringify(evidence.dispositions).includes(liveValue),
    };
    Object.assign(record, facts);
    liveSession = s3.session;
    assert.deepEqual([replay.status, fresh.status, again.status], ["duplicate", "received", "received"]);
    assert.deepEqual([s3.turn, s3.delivery], ["completed", "sent"]);
    assert.deepEqual([s4.turn, s4.delivery, s4.session], ["completed", "sent", s3.session]);
    assert.equal(facts.newDispatches, 2, "the replayed source was dispatched again");
    assert.equal(added.length, 1, JSON.stringify(added));
    assert.deepEqual([added[0].state, added[0].code, added[0].stopReceipt], ["active", null, null]);
    assert.deepEqual(facts.credentialAsks, [liveRef], "one read for the new launch only");
    assert.deepEqual(facts.outbound, [
      ["chat_id", ids.liveChat, "WORD-e3b3"],
      ["chat_id", ids.liveChat, "none"],
    ]);
    assert.equal(facts.standInChildBelowWorker, true, "one live stand-in below the worker expected: " + JSON.stringify(cli));
    assert.ok(facts.processes.some((p) => p.role === "app-server" && p.exitReceipt === null), JSON.stringify(facts.processes));
    // The value is nowhere but the child's environment: the stand-in saw it
    // under the reviewed name only, for the reviewed gateway, never as x-api-key.
    assert.equal(session.baseUrl, liveProfile.endpoint);
    assert.equal(session.apiKey, null);
    assert.equal(session.authTokenBytes, Buffer.byteLength(liveValue));
    assert.equal(session.authTokenSha256, sha(liveValue));
    assert.equal(facts.valueInWorkerLogs, false);
    assert.equal(facts.valueInDispositions, false);
    assert.equal(facts.modelRequests, 0, "the loopback model was asked on the live profile");
    return facts;
  });

  await scenario("live close: after refused launches the route closes normally; its live launch stops with receipts and nothing stays orphaned or reserved", async (record) => {
    const facts = await closedRoute(live1);
    Object.assign(record, facts);
    assert.equal(facts.closeError, null, "the route could not be closed: " + facts.closeError?.message);
    assert.equal(facts.lockAfterClose, false, "lock left after a graceful close");
    assert.equal(facts.launches.length, 3, JSON.stringify(facts.launches));
    for (const f of facts.launches) {
      assert.equal(f.state, "stopped", JSON.stringify(f));
      assert.equal(typeof f.stopReceipt, "string", JSON.stringify(f));
      assert.notEqual(f.code, "close_unconfirmed", JSON.stringify(f));
    }
    assert.deepEqual(facts.reservations, []);
    const child = facts.processes.find((p) => p.role === "app-server");
    assert.ok(child, "the live launch has no process row: " + JSON.stringify(facts.processes));
    assert.equal(typeof child.exitReceipt, "string");
    assert.equal(alive(child.pid), false, "the live child is still alive");
    assert.deepEqual(facts.liveClaudePids, []);
    assert.deepEqual(facts.unconfirmedLog, []);
    return facts;
  });

  // A new generation on the same site and selection, with the credential
  // present from the start. (Started inside its scenario so a failure there
  // reclaims it.)
  await scenario("live restart: refused and served sources stay duplicates across a restart, and a new source opens a new owned session on the restored credential", async (record) => {
    const live2 = await startWorker(site, "live-2");
    await live2.call("restoreCredential", { ref: liveRef, value: liveValue });
    const error = await activationError(live2);
    const before = launchIds();
    const refusedAgain = await receiveLive(live2, "om_live_1", "Remember WORD-e1a1. Reply OK.", { eventId: "evt_live_restart" });
    const servedAgain = await receiveLive(live2, "om_live_3", "Remember WORD-e3b3. Reply OK.", { eventId: "evt_live_restart" });
    const fresh = await receiveLive(live2, "om_live_5", "Remember WORD-e5c5. Reply OK.");
    const s5 = await waitFor(
      async () => {
        const s = await settled(live2, "om_live_5");
        return s.turn === "completed" && s.delivery === "sent" ? s : null;
      },
      "om_live_5 completed and its receipt sent",
    );
    const added = await addedLaunches(before, 1, false);
    const out = (await outbound(live2)).map((o) => [o.receiveIdType, o.receiveId, o.text]);
    const asks = await claudeAsks(live2);
    const facts = {
      activationError: error,
      refusedAgain,
      servedAgain,
      fresh,
      freshSettled: s5,
      newSession: liveSession !== null && s5.session !== liveSession,
      launches: added,
      credentialAsks: asks,
      outbound: out,
      closed: await closedRoute(live2),
    };
    Object.assign(record, facts);
    assert.equal(error, null, JSON.stringify(error));
    assert.deepEqual([refusedAgain.status, servedAgain.status, fresh.status], ["duplicate", "duplicate", "received"]);
    assert.deepEqual([s5.turn, s5.delivery], ["completed", "sent"]);
    assert.equal(facts.newSession, true);
    assert.equal(added.length, 1, JSON.stringify(added));
    assert.deepEqual([added[0].state, added[0].code, added[0].stopReceipt], ["active", null, null]);
    assert.deepEqual(asks, [liveRef]);
    assert.deepEqual(out, [["chat_id", ids.liveChat, "WORD-e5c5"]]);
    assert.equal(facts.closed.closeError, null);
    assert.equal(facts.closed.lockAfterClose, false);
    assert.equal(facts.closed.launches.length, 4, JSON.stringify(facts.closed.launches));
    for (const f of facts.closed.launches)
      assert.deepEqual([f.state, typeof f.stopReceipt], ["stopped", "string"], JSON.stringify(f));
    assert.deepEqual(facts.closed.reservations, []);
    assert.deepEqual(facts.closed.liveClaudePids, []);
    assert.deepEqual(facts.closed.unconfirmedLog, []);
    return facts;
  });

  // ---- hygiene: no orphan, nothing outside the site, production untouched.
  await scenario("hygiene: no process of the site survives and production is untouched", async () => {
    const sessions = ledger().sessions.map((s) => s.providerSession);
    const table = processTable();
    // The supervisor's own ancestry (this node, the shell that started it) is
    // never an orphan of the site.
    const ancestry = new Set();
    for (let p = process.pid; p && !ancestry.has(p); p = table.find((r) => r.pid === p)?.ppid ?? 0) ancestry.add(p);
    const orphans = table.filter(
      (p) =>
        !ancestry.has(p.pid) &&
        (sessions.some((s) => p.command.includes(s)) ||
          p.command.includes(workerModule) ||
          p.command.includes(site.packageDir) ||
          p.command.includes(site.root)),
    );
    assert.deepEqual(orphans, []);
    const productionAfter = { inventory: productionInventory(), facts: production() };
    const before = new Map(productionBefore.inventory.map((e) => [e[0], e]));
    const after = new Map(productionAfter.inventory.map((e) => [e[0], e]));
    const added = [...after.keys()].filter((k) => !before.has(k));
    const removed = [...before.keys()].filter((k) => !after.has(k));
    const changed = [...after.keys()].filter((k) => before.has(k) && String(before.get(k)) !== String(after.get(k)));
    // The ST never opens the production directory; the live production plugin
    // rewrites its own state.json while this run proceeds, so the inventory
    // diff is recorded and only a Claude file, the lock pid and the gateway
    // settings are asserted.
    assert.deepEqual(added.filter((k) => /claude/i.test(k)), [], "production gained a Claude file");
    assert.equal(productionAfter.facts.workerLockPid, productionBefore.facts.workerLockPid);
    assert.equal(productionAfter.facts.settingsMtime, productionBefore.facts.settingsMtime);
    return {
      orphans: 0,
      production: { added, removed, changed, workerLockPidUnchanged: true, gatewaySettingsMtimeUnchanged: true },
    };
  });

  for (const w of workers) if (w.alive) w.child.kill("SIGKILL");
  for (const release of gates.values()) release();
  gates.clear();
  evidence.model.requestCount = model.requests.length;
  evidence.model.requestBytes = model.requests.map((r) => Buffer.byteLength(JSON.stringify(r)));
  evidence.model.lastUserText = model.requests.map((r) => {
    const last = r.messages.at(-1).content;
    return Array.isArray(last) ? last.map((b) => b.text).join("") : last;
  });
  return evidence.failures.length ? 1 : 0;
}

// Evidence file: --evidence FILE, else <site>/evidence.json. Written after
// every scenario so a later supervisor fault still leaves the record.
function writeEvidence() {
  const out = value("--evidence");
  const file = out ?? (site && join(site.root, "evidence.json"));
  if (!file) return null;
  writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  return file;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  evidence.failures.push("supervisor");
  evidence.fatal = {
    message: String(error?.message ?? error).slice(0, 2000),
    stack: String(error?.stack ?? "").slice(0, 3000),
  };
  console.error("FATAL", evidence.fatal.message);
  code = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  evidence.result = evidence.result === "audit" ? "audit" : code === 0 ? "passed" : "failed";
  evidence.workerLogs = workers.flatMap((w) => w.logs.map((l) => ({ generation: w.generation, ...l })));
  if (site) evidence.sitekept = Boolean(flag("--keep") || value("--root")) || code !== 0;
  const file = writeEvidence();
  if (file) console.log("evidence:", file);
  else console.log(JSON.stringify(evidence, null, 2));
  if (site && !evidence.sitekept) await rm(site.root, { recursive: true, force: true }).catch(() => {});
  if (evidence.package.dir?.includes("cingcing-claude-st-package-") && !evidence.sitekept)
    await rm(resolve(evidence.package.dir, ".."), { recursive: true, force: true }).catch(() => {});
}
process.exit(code);
