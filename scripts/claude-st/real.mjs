#!/usr/bin/env node
// Real-entry supervisor for the Claude private-chat route: the verified
// product package (a0b5477) in an isolated HOME / state directory / Orca
// profile, connected to a real Feishu test application (long connection and
// REST sends) and to the live GLM gateway through Claude Code 2.1.81.
//
//   node scripts/claude-st/real.mjs --self-check [--sha a0b5477]
//       offline, no account: export, install, build, site, selection, the
//       real CLI up to the credential read (waiting_credentials), then the
//       stand-in executable with a synthetic 0600 secrets file. Nothing is
//       opened.
//   node scripts/claude-st/real.mjs --secrets FILE [--sha a0b5477]
//       [--turns 2] [--tail 30] [--duration 900] [--evidence FILE] [--keep]
//       [--probe-only]
//       the real run. The tool itself never sends anything: a person writes
//       the test messages in the bound private chat; the supervisor observes
//       the product's own ledger and records correlatable receipts (the
//       Feishu message ids in and out).
//
// --sha exports that commit of this repository into a temporary detached
// worktree, installs its dependencies, copies this supervisor and its worker
// there and re-runs itself inside (the ST files live on another lineage than
// the product). The export is removed afterwards unless --keep-export.
//
// Secrets file: JSON, mode 0600, outside the repository, read by the worker
// alone (and by this supervisor for the non-secret identifiers only); never
// printed, never copied:
//   { "appId": "cli_…", "appSecret": "…", "glmCredential": "…",
//     "owner": { "openId": "ou_…", "chatId": "oc_…" } }
// Without "owner" the run first listens for one binding probe (one message
// the person sends in that private chat) and writes the ids it carries back
// into the same file. Nothing here reaches the production state directory,
// the real Orca profile or host, or ~/.claude.
import assert from "node:assert/strict";
import { execFile, execFileSync, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../../src/core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const workerModule = join(here, "real-worker.mjs");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const execute = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tool = "scripts/claude-st/real.mjs";
const product = {
  project: "st-live",
  profile: "claude-live-glm-5.4",
  gateway: "https://open.bigmodel.cn/api/anthropic",
  model: "glm-5.4",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
};
const credentialRef = `claude:${product.project}:${product.profile}`;
const productionState = join(process.env.HOME ?? "", ".local/share/cingcing");
const gatewaySettings = join(process.env.HOME ?? "", ".claude/settings.json");
const idShape = /^[A-Za-z0-9_]{3,64}$/;
const say = (text) => {
  console.log(text);
  evidence.timeline.push({ at: new Date().toISOString(), text });
};

const evidence = {
  tool,
  startedAt: new Date().toISOString(),
  preflight: {},
  package: {},
  site: {},
  handover: {},
  timeline: [],
  failures: [],
};

// ---------------------------------------------------------------- export
// Run inside a detached export of the product commit (see the header).
async function runInsideExport(commit) {
  const commonDir = realpathSync(
    resolve(repo, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repo, encoding: "utf8" }).trim()),
  );
  const mainRepo = dirname(commonDir);
  const head = execFileSync("git", ["-C", mainRepo, "rev-parse", "--short", commit + "^{commit}"], {
    encoding: "utf8",
  }).trim();
  const secrets = value("--secrets");
  // Fail before anything is exported: the file must already be sound.
  if (secrets) readHandover(secrets, mainRepo, Boolean(flag("--probe-only")));
  const dir = await mkdtemp(join(tmpdir(), `cingcing-real-${head}-`));
  execFileSync("git", ["-C", mainRepo, "worktree", "add", "--detach", dir, commit], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  console.log("export", head, "at", dir);
  let code = 1;
  try {
    try {
      execFileSync("npm", ["ci", "--no-audit", "--no-fund"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 300000,
      });
    } catch (error) {
      throw new Error("npm ci failed in the export: " + String(error?.stderr ?? error?.message ?? error).slice(-1500));
    }
    await copyFile(join(here, "real.mjs"), join(dir, "scripts/claude-st/real.mjs"));
    await copyFile(workerModule, join(dir, "scripts/claude-st/real-worker.mjs"));
    const inner = argv.filter((a, i) => a !== "--sha" && a !== "--keep-export" && argv[i - 1] !== "--sha");
    // The inner run owns Ctrl-C (it closes the route and writes evidence);
    // this process only cleans the export up afterwards.
    process.on("SIGINT", () => {});
    code = await new Promise((done) => {
      const child = spawn(process.execPath, [join(dir, "scripts/claude-st/real.mjs"), ...inner], {
        cwd: dir,
        stdio: "inherit",
        env: { ...process.env, CINGCING_REAL_INSIDE: "1" },
      });
      child.on("error", (error) => {
        console.error("FATAL cannot start the inner run:", error.message);
        done(1);
      });
      child.on("exit", (c, s) => done(c ?? (s ? 1 : 0)));
    });
  } finally {
    if (flag("--keep-export")) console.log("export kept:", dir);
    else {
      execFileSync("git", ["-C", mainRepo, "worktree", "remove", "--force", dir], { stdio: "ignore" });
      execFileSync("git", ["-C", mainRepo, "worktree", "prune"], { stdio: "ignore" });
    }
  }
  return code;
}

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
      return { path: binary, version: stdout.trim(), qualified: stdout.trim().startsWith("2.1.81 ") };
    } catch {}
  }
  return null;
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
  const lock = join(productionState, "worker.lock");
  return {
    directory: productionState,
    workerLockPid: existsSync(lock) ? readFileSync(lock, "utf8").trim() : null,
    claudeRoutingFile: existsSync(join(productionState, "claude-routing.json")),
    claudeLedger: existsSync(join(productionState, "managed-claude.sqlite")),
    settingsMtime: existsSync(gatewaySettings) ? Math.floor(statSync(gatewaySettings).mtimeMs) : null,
  };
}
function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}
function gitClean() {
  try {
    return (
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repo, encoding: "utf8" }).trim() ===
      ""
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- handover
// The identifiers are returned; the two secret values are only checked to be
// present and well-formed, never kept by this process.
function readHandover(file, forbiddenRoot, probeOnly) {
  file = resolve(file);
  const st = lstatSync(file);
  if (!st.isFile()) throw new Error("secrets file must be a regular file, not a symlink: " + file);
  if (st.mode & 0o077) throw new Error("secrets file must be readable by its owner only: chmod 600 " + file);
  if (process.getuid && st.uid !== process.getuid()) throw new Error("secrets file must belong to the current user");
  if (st.size > 65536) throw new Error("secrets file is too large");
  if (file.startsWith(realpathSync(forbiddenRoot) + "/"))
    throw new Error("secrets file must live outside the repository: " + file);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const secret = (v, name) => {
    if (typeof v !== "string" || !v.trim() || v.length > 256 || /[\r\n]/.test(v))
      throw new Error("secrets file: " + name + " is missing or malformed");
    return v;
  };
  const id = (v, name) => {
    if (typeof v !== "string" || !idShape.test(v)) throw new Error("secrets file: " + name + " must look like a Feishu id");
    return v;
  };
  const owner =
    parsed?.owner && typeof parsed.owner === "object"
      ? { openId: id(parsed.owner.openId, "owner.openId"), chatId: id(parsed.owner.chatId, "owner.chatId") }
      : null;
  if (!owner && !probeOnly && flag("--no-probe")) throw new Error("secrets file has no owner and --no-probe was given");
  return {
    file,
    appId: id(parsed?.appId, "appId"),
    appSecret: secret(parsed?.appSecret, "appSecret"),
    glmCredential: secret(parsed?.glmCredential, "glmCredential"),
    owner,
  };
}
// One binding probe through the SDK alone (the product is not running yet):
// listen on the test application's long connection until one private-chat
// message arrives, take the sender's open_id and the chat_id it names, close
// the connection and write them into the secrets file (mode preserved).
// Nothing is sent.
async function bindingProbe(handover, timeoutMs) {
  const sdk = await import("@larksuiteoapi/node-sdk");
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  let captured = null,
    ready = false,
    failure = null;
  const ws = new sdk.WSClient({
    appId: handover.appId,
    appSecret: handover.appSecret,
    appType: sdk.AppType.SelfBuild,
    logger: quiet,
    wsConfig: { pingTimeout: 30 },
    onReady: () => {
      ready = true;
      say(`probe: long connection ready; send ONE message in the test private chat within ${timeoutMs / 1000} s`);
    },
    onError: (error) => {
      failure = error;
    },
  });
  const dispatcher = new sdk.EventDispatcher({ logger: quiet }).register({
    "im.message.receive_v1": async (data) => {
      captured ??= data;
      return {};
    },
  });
  ws.start({ eventDispatcher: dispatcher }).catch((error) => {
    failure = error;
  });
  const deadline = Date.now() + timeoutMs;
  while (!captured && !failure && Date.now() < deadline) await sleep(100);
  const message = captured?.message ?? {};
  const openId = captured?.sender?.sender_id?.open_id;
  await ws.close({ force: true });
  const red = (s) => String(s).split(handover.appSecret).join("[redacted]").split(handover.glmCredential).join("[redacted]");
  if (failure) throw new Error("probe: the long connection failed: " + red(failure.message));
  if (!captured) throw new Error("probe: no message arrived in time");
  if (message.chat_type !== "p2p" || !idShape.test(openId ?? "") || !idShape.test(message.chat_id ?? ""))
    throw new Error("probe: the first event is not a private-chat message from a user: " + JSON.stringify({ type: message.chat_type, openId, chatId: message.chat_id }));
  let text = null;
  try {
    text = JSON.parse(message.content ?? "{}").text ?? null;
  } catch {}
  return {
    openId,
    chatId: message.chat_id,
    messageId: message.message_id ?? null,
    text: typeof text === "string" ? text.slice(0, 200) : null,
    connectionStateAfterClose: ws.getConnectionStatus?.().state ?? null,
  };
}

// ---------------------------------------------------------------- package
async function buildPackage() {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-real-package-"));
  const started = Date.now();
  execFileSync(process.execPath, [join(repo, "scripts/build.mjs")], {
    cwd: repo,
    timeout: 120000,
    env: { ...process.env, CINGCING_BUILD_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const file of ["main.mjs", "managed-claude-routing.mjs"])
    assert.ok(existsSync(join(dir, file)), "package lacks " + file);
  evidence.package = {
    dir,
    built: { inMs: Date.now() - started, from: { head: gitHead(), clean: gitClean() } },
    entrySha256: sha(readFileSync(join(dir, "main.mjs"))),
    routeSha256: sha(readFileSync(join(dir, "managed-claude-routing.mjs"))),
  };
  return dir;
}

// ---------------------------------------------------------------- site
async function createSite(packageDir, offline) {
  const root = (value("--root") && resolve(value("--root"))) || (await mkdtemp(join(tmpdir(), "cingcing-claude-real-")));
  const home = join(root, "home"),
    stateDir = join(home, ".local/share/cingcing"),
    profile = join(root, "orca-profile"),
    workspace = join(root, "workspace"),
    tmp = join(root, "tmp"),
    bin = join(root, "bin");
  for (const dir of [stateDir, profile, workspace, tmp, bin]) await mkdir(dir, { recursive: true, mode: 0o700 });
  // The worker refuses to start outside a site marked by this tool, and a
  // live worker refuses a site marked offline (and the other way round).
  await writeFile(join(root, "site.json"), JSON.stringify({ tool, offline }), { mode: 0o600 });
  // Sandbox PATH: the CLI is a node script with an env shebang, so node must
  // be resolvable; the real orca CLI is deliberately not on it. The real CLI
  // is linked by its version probe alone; the profile's executable is set per
  // phase (real CLI, or offline the test-local stand-in).
  await rm(join(bin, "node"), { force: true });
  await symlink(process.execPath, join(bin, "node"));
  const claude = await findClaude();
  if (claude) {
    await rm(join(bin, "claude"), { force: true });
    await symlink(claude.path, join(bin, "claude"));
  }
  return { root, home, stateDir, profile, workspace, tmp, bin, packageDir, claude, path: bin + ":/usr/bin:/bin:/usr/sbin:/sbin" };
}
async function seedProject(site, appId, ownerId) {
  const workspacePath = await realpath(site.workspace);
  const store = new Store(join(site.stateDir, "state.json"));
  await store.load();
  await store.transact((s) => {
    s.projects.push(
      createProject({
        id: product.project,
        name: "ST Live",
        workspacePath,
        worktreeId: "st-live-worktree",
        terminalHandle: "live-terminal",
        appId,
        ownerId,
        allowedChatIds: [],
        defaultTarget: "dm-agent",
        targets: [
          {
            id: "dm-agent",
            label: "私聊对象",
            workspacePath,
            worktreeId: "st-live-dm-worktree",
            terminalHandle: "live-terminal",
            harness: "codex",
          },
        ],
        bootstrapStatus: "delivered",
        introductionEstablished: true,
      }),
    );
  });
  await store.drain();
  const state = JSON.parse(readFileSync(join(site.stateDir, "state.json"), "utf8"));
  return {
    projects: state.projects.map((p) => [p.id, p.status, p.appId, p.ownerId]),
    ownerPilotLedgerPresent: "ownerPilotLedger" in state,
    managedRuntimeRoutesPresent: "managedRuntimeRoutes" in state,
  };
}
// The live profile for the reviewed gateway; the executable is the real CLI
// (or, offline only, the test-local stand-in).
const liveProfile = (executable) => ({
  id: product.profile,
  provider: "claude",
  mode: "live",
  executable,
  model: product.model,
  contractVersion: "claude-dm-v1",
  contract: product.contract,
  endpoint: product.gateway,
});
async function writeSelection(site, executable, binding) {
  await writeFile(
    join(site.stateDir, "claude-routing.json"),
    JSON.stringify({ projects: [binding], profile: liveProfile(executable) }),
    { mode: 0o600 },
  );
}

// ---------------------------------------------------------------- workers
const workers = [];
async function startWorker(site, generation, { secretsFile = null, offline = false } = {}) {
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
      CINGCING_ST_REAL_PROJECT: product.project,
      CINGCING_ST_REAL_PROFILE: product.profile,
      ...(secretsFile ? { CINGCING_ST_REAL_SECRETS: secretsFile } : {}),
      ...(offline ? { CINGCING_ST_REAL_OFFLINE: "1" } : {}),
    },
  });
  const logs = [];
  const record = (stream, kind) => {
    stream.setEncoding("utf8");
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (logs.length < 2000) logs.push({ kind, text: line.slice(0, 600) });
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
  const exited = new Promise((done) => {
    child.on("exit", (code, signal) => {
      rejectAll(`ST worker generation ${generation} exited (${code ?? signal})`);
      done({ code, signal });
    });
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
async function stopWorker(w) {
  if (!w.alive) return w.exited;
  try {
    await w.call("close", {}, 60000);
  } catch (error) {
    // A close the product could not confirm is recorded and judged where it
    // matters (launch states, lock, log line), not here.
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
function processTable() {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}
// The CLI rewrites its process title, so ps never names it; the product's own
// durable row (managed_processes) is the only trustworthy handle for a live
// CLI of the site.
function liveClaudePids(stateDir) {
  const file = join(stateDir, "managed-claude.sqlite");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
  try {
    return db
      .prepare("SELECT pid FROM managed_processes WHERE role='app-server' AND exit_receipt IS NULL ORDER BY pid")
      .all()
      .map((r) => r.pid)
      .filter((pid) => alive(pid));
  } finally {
    db.close();
  }
}
async function waitFor(predicate, what, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, "timed out waiting for " + what);
    await sleep(50);
  }
}

// ---------------------------------------------------------------- ledger
let site = null;
function ledger() {
  const file = join(site.stateDir, "managed-claude.sqlite");
  const empty = { claims: [], sessions: [], turns: [], dispatches: [], deliveries: [], launchFacts: [], processes: [], reservations: [] };
  if (!existsSync(file)) return empty;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  try {
    return {
      claims: rows("SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at"),
      sessions: rows(
        "SELECT id, provider, provider_session AS providerSession, capability_version AS capability, state, generation, channel_kind AS kind FROM owned_sessions ORDER BY rowid",
      ),
      turns: rows(
        `SELECT m.source_key AS messageId, t.status, t.input_seq AS seq, t.generation, t.uncertain_reason AS reason, t.session
           FROM managed_turns t JOIN messages m ON m.id=t.message ORDER BY t.input_seq`,
      ),
      dispatches: rows(
        "SELECT source_key AS messageId, launch, session, generation, epoch, code FROM managed_dispatches ORDER BY rowid",
      ),
      deliveries: rows(
        `SELECT m.source_key AS messageId, y.state, y.external_message_id AS externalId, y.blocked_code AS blockedCode
           FROM managed_outbox o JOIN managed_turns t ON t.id=o.turn_id JOIN messages m ON m.id=t.message
           LEFT JOIN managed_deliveries y ON y.outbox_id=o.id ORDER BY o.seq`,
      ),
      launchFacts: rows("SELECT id, enrollment, workspace, state, code, stop_receipt AS stopReceipt FROM managed_launches ORDER BY id"),
      processes: rows("SELECT launch, role, pid, exit_receipt AS exitReceipt FROM managed_processes ORDER BY rowid"),
      reservations: rows("SELECT workspace, launch FROM managed_workspace_reservations ORDER BY rowid"),
    };
  } finally {
    db.close();
  }
}
const settled = (messageId) => {
  const l = ledger();
  const turn = l.turns.find((t) => t.messageId === messageId);
  const dispatch = l.dispatches.find((d) => d.messageId === messageId);
  const delivery = l.deliveries.filter((d) => d.messageId === messageId).at(-1);
  return {
    turn: turn?.status ?? null,
    reason: turn?.reason ?? null,
    session: turn?.session ?? null,
    code: dispatch?.code ?? null,
    delivery: delivery?.state ?? "none",
    externalId: delivery?.externalId ?? null,
  };
};
async function waitConnected(w, timeoutMs = 90000) {
  let errors = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const projects = await w.call("projects");
    if (projects.length && projects.every((p) => p.connectionStatus === "connected")) return projects;
    if (projects.some((p) => p.connectionStatus === "error")) {
      if (++errors >= 3)
        throw new Error(
          "the project did not connect: " +
            JSON.stringify(projects) +
            "\n" +
            w.logs.slice(-12).map((l) => l.text).join("\n"),
        );
    } else errors = 0;
    await sleep(500);
  }
  throw new Error("timed out waiting for the Feishu long connection: " + JSON.stringify(await w.call("projects")));
}
async function closeAndCheck(w) {
  const exit = await stopWorker(w);
  await waitFor(async () => !alive(w.pid), w.generation + " exit");
  const l = ledger();
  return {
    exit,
    closeError: w.closeError ?? null,
    lockAfterClose: existsSync(join(site.stateDir, "worker.lock")),
    launches: l.launchFacts,
    processes: l.processes,
    reservations: l.reservations,
    liveClaudePids: liveClaudePids(site.stateDir),
    unconfirmedLog: w.logs.filter((x) => x.text.includes("后台关闭未全部完成")).map((x) => x.text),
  };
}
function assertClosedCleanly(closed) {
  assert.equal(closed.closeError, null, "the route could not be closed: " + closed.closeError?.message);
  assert.equal(closed.lockAfterClose, false, "lock left after a graceful close");
  assert.deepEqual(closed.unconfirmedLog, [], "the close was not confirmed");
  assert.ok(closed.launches.length >= 1, "no launch was recorded");
  for (const f of closed.launches) {
    assert.equal(f.state, "stopped", JSON.stringify(f));
    assert.equal(typeof f.stopReceipt, "string", JSON.stringify(f));
    assert.notEqual(f.code, "close_unconfirmed", JSON.stringify(f));
  }
  assert.deepEqual(closed.reservations, [], "a workspace reservation survived the close");
  assert.deepEqual(closed.liveClaudePids, [], "a live CLI survived the close");
  for (const p of closed.processes) assert.equal(alive(p.pid), false, "a recorded process is still alive: " + p.pid);
}
function hygiene(productionBefore) {
  const sessions = ledger().sessions.map((s) => s.providerSession);
  const table = processTable();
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
  const after = production();
  const before = new Map(productionBefore.inventory.map((e) => [e[0], e]));
  const now = new Map(productionInventory().map((e) => [e[0], e]));
  const added = [...now.keys()].filter((k) => !before.has(k));
  const facts = {
    orphans: orphans.map((p) => ({ pid: p.pid, command: p.command.slice(0, 160) })),
    production: {
      added,
      claudeFilesAdded: added.filter((k) => /claude/i.test(k)),
      workerLockPidUnchanged: after.workerLockPid === productionBefore.facts.workerLockPid,
      gatewaySettingsMtimeUnchanged: after.settingsMtime === productionBefore.facts.settingsMtime,
    },
  };
  assert.deepEqual(facts.orphans, [], "a process of the site survived");
  assert.deepEqual(facts.production.claudeFilesAdded, [], "production gained a Claude file");
  assert.equal(facts.production.workerLockPidUnchanged, true, "the production worker lock changed");
  assert.equal(facts.production.gatewaySettingsMtimeUnchanged, true, "~/.claude/settings.json changed");
  return facts;
}

// ---------------------------------------------------------------- self-check
async function runSelfCheck(claude) {
  const packageDir = await buildPackage();
  site = await createSite(packageDir, true);
  evidence.site = { root: site.root, stateDir: site.stateDir, isolatedProfile: site.profile };
  const binding = { projectId: product.project, ownerId: "ou_st_owner", appId: "cli_st_placeholder", chatId: "oc_st_dm" };
  evidence.site.seeded = await seedProject(site, binding.appId, binding.ownerId);
  assert.equal(evidence.site.seeded.ownerPilotLedgerPresent, false);
  assert.equal(evidence.site.seeded.managedRuntimeRoutesPresent, false);
  const receive = (w, messageId, text) => w.call("receive", { messageId, text, app: binding.appId, actor: binding.ownerId, chat: binding.chatId });
  const liveValue = "st-synthetic-glm-credential";
  const secretsPath = join(site.root, "secrets.json");
  const phases = (evidence.selfCheck = {});
  let w = await startWorker(site, "selfcheck-1", { offline: true });

  // 1. The real executable, no credential anywhere: the source settles
  //    waiting_credentials with its launch released before anything starts.
  await writeSelection(site, claude.path, binding);
  await w.call("activate", {}, 60000);
  const connected = await waitConnected(w);
  const first = await receive(w, "om_real_1", "Remember WORD-a1. Reply OK.");
  await waitFor(async () => settled("om_real_1").code !== null, "the source to settle");
  const l1 = ledger();
  const p1 = (phases.realCliWithoutCredential = {
    connected,
    first,
    settled: settled("om_real_1"),
    dispatches: l1.dispatches,
    launches: l1.launchFacts,
    processes: l1.processes,
    sessions: l1.sessions.length,
    outbound: (await w.call("outbound")).length,
    terminal: (await w.call("terminal")).length,
    asks: await w.call("secretAsks"),
    liveClaudePids: liveClaudePids(site.stateDir),
    closed: await closeAndCheck(w),
  });
  assert.equal(first.status, "received");
  assert.deepEqual([p1.settled.turn, p1.settled.delivery, p1.settled.code], [null, "none", "waiting_credentials"]);
  assert.deepEqual(p1.dispatches.map((d) => [d.messageId, d.code, d.launch, d.session]), [["om_real_1", "waiting_credentials", null, null]]);
  assert.equal(p1.launches.length, 1, JSON.stringify(p1.launches));
  assert.deepEqual([p1.launches[0].state, p1.launches[0].code, typeof p1.launches[0].stopReceipt], ["stopped", null, "string"]);
  assert.deepEqual(p1.processes, []);
  assert.equal(p1.sessions, 0);
  assert.deepEqual([p1.outbound, p1.terminal, p1.liveClaudePids.length], [0, 0, 0]);
  assert.ok(p1.asks.includes(credentialRef), JSON.stringify(p1.asks));
  assertClosedCleanly(p1.closed);

  // 2. A synthetic 0600 secrets file and the stand-in executable (never opens
  //    a connection): the credential read from the file reaches the child's
  //    environment alone, and the value is in no log.
  const standIn = join(repo, "test/fixtures/claude-env-probe.mjs");
  assert.ok(existsSync(standIn), "the test-local Claude stand-in is missing: " + standIn);
  await writeFile(
    secretsPath,
    JSON.stringify({ appId: binding.appId, appSecret: "st-synthetic-app-secret", glmCredential: liveValue, owner: { openId: binding.ownerId, chatId: binding.chatId } }),
    { mode: 0o600 },
  );
  await writeSelection(site, standIn, binding);
  await rm(join(site.workspace, ".claude-env-probe-session.json"), { force: true });
  w = await startWorker(site, "selfcheck-2", { offline: true, secretsFile: secretsPath });
  await w.call("activate", {}, 60000);
  await waitConnected(w);
  const s1 = await receive(w, "om_real_2", "Remember WORD-b2. Reply OK.");
  await waitFor(async () => settled("om_real_2").turn === "completed", "the first turn");
  const s2 = await receive(w, "om_real_3", "Return the remembered word.");
  await waitFor(async () => settled("om_real_3").turn === "completed", "the second turn");
  const probe = JSON.parse(await readFile(join(site.workspace, ".claude-env-probe-session.json"), "utf8"));
  const l2 = ledger();
  const p2 = (phases.syntheticSecretsFile = {
    s1,
    s2,
    first: settled("om_real_2"),
    second: settled("om_real_3"),
    outbound: (await w.call("outbound")).map((o) => [o.receiveIdType, o.receiveId, o.text]),
    asks: (await w.call("secretAsks")).filter((k) => k === credentialRef || k === `app:${product.project}`),
    facts: await w.call("facts"),
    probe: { baseUrl: probe.baseUrl, apiKey: probe.apiKey, authTokenBytes: probe.authTokenBytes, authTokenSha256: probe.authTokenSha256 },
    sessions: l2.sessions.map((s) => [s.provider, s.capability, s.state]),
    launches: l2.launchFacts,
    valueInWorkerLogs: ["st-synthetic-app-secret", liveValue].some((v) => JSON.stringify(w.logs).includes(v)),
    liveClaudePids: liveClaudePids(site.stateDir),
    closed: await closeAndCheck(w),
  });
  assert.deepEqual([s1.status, s2.status], ["received", "received"]);
  assert.deepEqual([p2.first.turn, p2.first.delivery, p2.second.turn, p2.second.delivery, p2.second.session === p2.first.session], ["completed", "sent", "completed", "sent", true]);
  assert.deepEqual(p2.outbound, [["chat_id", binding.chatId, "WORD-b2"], ["chat_id", binding.chatId, "none"]]);
  assert.ok(p2.asks.includes(`app:${product.project}`), JSON.stringify(p2.asks));
  assert.equal(p2.asks.filter((k) => k === credentialRef).length, 1, "the credential must be read once per launch: " + JSON.stringify(p2.asks));
  assert.deepEqual(p2.facts.secretsPresent, { app: true, claude: true });
  assert.equal(probe.baseUrl, product.gateway);
  assert.equal(probe.apiKey, null);
  assert.deepEqual([probe.authTokenBytes, probe.authTokenSha256], [Buffer.byteLength(liveValue), sha(liveValue)]);
  assert.equal(p2.valueInWorkerLogs, false);
  assert.equal(p2.liveClaudePids.length, 1);
  assertClosedCleanly(p2.closed);
  for (const p of p2.closed.processes) if (p.role === "app-server") assert.equal(typeof p.exitReceipt, "string");
  const child = p2.closed.processes.find((p) => p.role === "app-server");
  assert.ok(child && p2.closed.launches.some((f) => f.id === child.launch && f.state === "stopped"));

  // 3. A secrets file readable by others is refused before anything starts.
  const loose = join(site.root, "secrets-loose.json");
  await writeFile(loose, await readFile(secretsPath), { mode: 0o644 });
  chmodSync(loose, 0o644);
  const bad = await startWorker(site, "selfcheck-3", { offline: true, secretsFile: loose });
  const exit = await bad.exited;
  phases.looseFileRefused = {
    exit,
    refused: JSON.stringify(bad.logs).includes("secrets file must be readable by its owner only"),
    started: bad.logs.some((l) => /activatePlugin|Cingcing/.test(l.text)),
  };
  assert.notEqual(exit.code, 0, "a loose secrets file was accepted");
  assert.equal(phases.looseFileRefused.refused, true);
  assert.equal(phases.looseFileRefused.started, false, "the plugin was activated despite a loose secrets file");
  assert.equal(existsSync(join(site.stateDir, "worker.lock")), false);

  await rm(secretsPath, { force: true });
  await rm(loose, { force: true });
  phases.hygiene = hygiene(productionBefore);
  return true;
}

// ---------------------------------------------------------------- real run
async function runReal(claude, handover) {
  evidence.handover = { file: handover.file, appId: handover.appId, owner: handover.owner, credentialRef };
  if (!handover.owner) {
    const probe = await bindingProbe(handover, Number(value("--probe-timeout") ?? 300) * 1000);
    say(`probe: captured open_id ${probe.openId} chat_id ${probe.chatId} (message ${probe.messageId}${probe.text ? ", " + JSON.stringify(probe.text) : ""})`);
    assert.notEqual(probe.connectionStateAfterClose, "connected", "the probe's long connection is still open");
    // Write the ids back into the same file; the secrets stay where they are.
    const parsed = JSON.parse(readFileSync(handover.file, "utf8"));
    parsed.owner = { openId: probe.openId, chatId: probe.chatId };
    writeFileSync(handover.file, JSON.stringify(parsed, null, 2) + "\n");
    chmodSync(handover.file, 0o600);
    handover.owner = parsed.owner;
    evidence.handover.probe = { messageId: probe.messageId, text: probe.text, connectionStateAfterClose: probe.connectionStateAfterClose };
  }
  if (flag("--probe-only")) {
    say("probe-only: owner ids written; nothing else was started");
    return true;
  }
  const packageDir = await buildPackage();
  site = await createSite(packageDir, false);
  evidence.site = { root: site.root, stateDir: site.stateDir, isolatedProfile: site.profile };
  const binding = { projectId: product.project, ownerId: handover.owner.openId, appId: handover.appId, chatId: handover.owner.chatId };
  evidence.site.seeded = await seedProject(site, binding.appId, binding.ownerId);
  await writeSelection(site, claude.path, binding);
  const w = await startWorker(site, "live", { secretsFile: handover.file });
  evidence.worker = await w.call("facts");
  assert.deepEqual(evidence.worker.secretsPresent, { app: true, claude: true });
  await w.call("activate", {}, 60000);
  evidence.activation = { projects: await waitConnected(w) };
  say(`ready: Feishu long connection up for ${handover.appId}; send the test messages in the bound private chat (${evidence.activation.projects[0].ingress ? "ingress counters live" : "no ingress counters"})`);

  const expectedTurns = Number(value("--turns") ?? 2);
  const tailMs = Number(value("--tail") ?? 30) * 1000;
  const durationMs = Number(value("--duration") ?? 900) * 1000;
  const deadline = Date.now() + durationMs;
  let interrupted = false;
  process.on("SIGINT", () => {
    if (!interrupted) say("interrupt: closing");
    interrupted = true;
  });
  const counts = { claims: 0, dispatches: 0, turns: 0, deliveries: 0 };
  let tailStart = null;
  for (;;) {
    const l = ledger();
    for (const c of l.claims.slice(counts.claims)) say(`claim    ${c.messageId}`);
    for (const d of l.dispatches.slice(counts.dispatches))
      say(`dispatch ${d.messageId} ${d.code ?? "bound"} launch=${d.launch ?? "-"} session=${d.session ?? "-"}`);
    for (const t of l.turns.slice(counts.turns)) say(`turn     ${t.messageId} ${t.status}${t.reason ? " " + t.reason : ""}`);
    for (const d of l.deliveries.slice(counts.deliveries)) say(`reply    ${d.messageId} ${d.state} ${d.externalId ?? ""}`);
    Object.assign(counts, { claims: l.claims.length, dispatches: l.dispatches.length, turns: l.turns.length, deliveries: l.deliveries.length });
    const settledTurns = l.turns.filter((t) => !["submitting", "running", "queued", "pending"].includes(t.status)).length;
    if (interrupted) break;
    if (settledTurns >= expectedTurns) {
      tailStart ??= Date.now();
      if (Date.now() - tailStart >= tailMs) break;
    }
    if (Date.now() >= deadline) {
      say("duration reached");
      break;
    }
    await sleep(500);
  }
  evidence.final = { projects: await w.call("projects"), secretAsks: (await w.call("secretAsks")).reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {}), closed: await closeAndCheck(w) };
  const l = ledger();
  evidence.ledger = l;
  const completed = l.turns.filter((t) => t.status === "completed");
  const answered = l.deliveries.filter((d) => d.state === "sent" && /^om_[A-Za-z0-9]+$/.test(d.externalId ?? ""));
  const checks = (evidence.checks = {
    turnsCompleted: { ok: completed.length >= expectedTurns, completed: completed.length, expected: expectedTurns, claims: l.claims.length },
    everyClaimAnswered: { ok: l.claims.length > 0 && answered.length === l.claims.length, answered: answered.length, claims: l.claims.length },
    oneOwnedSession: { ok: l.sessions.length === 1 && l.sessions[0].provider === "claude", sessions: l.sessions.map((s) => [s.provider, s.capability, s.state]) },
    closeConfirmed: { ok: evidence.final.closed.closeError === null && evidence.final.closed.lockAfterClose === false && evidence.final.closed.unconfirmedLog.length === 0 },
  });
  assertClosedCleanly(evidence.final.closed);
  for (const p of evidence.final.closed.processes) if (p.role === "app-server") assert.equal(typeof p.exitReceipt, "string");
  evidence.hygiene = hygiene(productionBefore);
  for (const [name, c] of Object.entries(checks)) if (!c.ok) evidence.failures.push(name);
  return evidence.failures.length ? 1 : 0;
}

// ---------------------------------------------------------------- main
let productionBefore = null;
async function main() {
  const shaValue = value("--sha");
  if (shaValue && !process.env.CINGCING_REAL_INSIDE) return runInsideExport(shaValue);
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24, "node >= 24 required (node:sqlite)");
  const claude = await findClaude();
  assert.ok(claude?.qualified, "Claude Code 2.1.81 is required: " + JSON.stringify(claude));
  evidence.toolSha256 = {
    "scripts/claude-st/real.mjs": sha(readFileSync(fileURLToPath(import.meta.url))),
    "scripts/claude-st/real-worker.mjs": sha(readFileSync(workerModule)),
  };
  productionBefore = { inventory: productionInventory(), facts: production() };
  evidence.preflight = {
    node: process.version,
    claude,
    repo: { head: gitHead(), clean: gitClean() },
    production: productionBefore.facts,
    productionInventoryEntries: productionBefore.inventory.length,
  };
  if (flag("--self-check")) {
    const ok = await runSelfCheck(claude);
    return ok ? 0 : 1;
  }
  const secrets = value("--secrets");
  assert.ok(secrets, "--secrets FILE is required (see the header)");
  const handover = readHandover(secrets, repo, Boolean(flag("--probe-only")));
  return (await runReal(claude, handover)) ? 1 : 0;
}
function writeEvidence() {
  const out = value("--evidence");
  const file = out ?? (site && join(site.root, "evidence.json"));
  if (!file) return null;
  writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  return file;
}

let code = 1;
const outer = Boolean(value("--sha")) && !process.env.CINGCING_REAL_INSIDE;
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
  evidence.result = code === 0 ? "passed" : "failed";
  evidence.workerLogs = workers.flatMap((w) => w.logs.map((l) => ({ generation: w.generation, ...l })));
  for (const w of workers) if (w.alive) w.child.kill("SIGKILL");
  // The outer --sha run only exported and re-ran; the evidence belongs to the
  // inner run, which wrote it to the same path.
  const keep = Boolean(flag("--keep") || value("--root"));
  const file = outer ? null : writeEvidence();
  if (file) console.log("evidence:", file, evidence.result);
  else if (!outer) console.log(JSON.stringify(evidence, null, 2));
  if (site && !keep) await rm(site.root, { recursive: true, force: true }).catch(() => {});
  if (evidence.package.dir?.includes("cingcing-real-package-") && !keep)
    await rm(evidence.package.dir, { recursive: true, force: true }).catch(() => {});
}
process.exit(code);
