// Actual paired release entries in Orca's installed worker loader, with private
// Core/SQLite state and a fixture host that never grants app credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createProject, Store } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { createProjectWorkerWatch } from "../src/project-worker-watch.mjs";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";
import { bundleOwnerPair } from "./release/bundle-owner-pair.mjs";
import {
  identity,
  loader,
  originalProcess,
  sha,
} from "./release/owner-pilot-site.mjs";
import { checkWorkerOutboxFallback } from "./release/worker-outbox-preflight.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [oldEntry, nodeExecutable] = process.argv.slice(2);
assert.ok(
  process.versions.electron && nodeExecutable,
  "Run the Orca Helper as Node and pass a standalone Node pathname",
);
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const stage = realpathSync(
  mkdtempSync(join(tmpdir(), "cingcing-worker-outbox-release-")),
);
const json = (file, value) =>
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const inventory = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        return [file.slice(dir.length + 1), sha(readFileSync(file))];
      }),
  );

try {
  const home = join(stage, "home"),
    stateDir = join(home, ".local/share/cingcing"),
    file = join(stateDir, "state.json"),
    sql = join(stateDir, "conversations.sqlite"),
    hostProfile = join(stage, "profile"),
    stock = join(stage, "stock"),
    candidate = join(stage, "candidate"),
    fallback = join(stage, "rollback"),
    oldRoot = join(stage, "original"),
    retiredRoot = join(stage, "original-retired"),
    backup = join(stage, "stopped-backup");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(hostProfile, "plugins-data"), { recursive: true });
  mkdirSync(oldRoot);
  mkdirSync(backup);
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

  execFileSync(process.execPath, [join(root, "scripts/build.mjs")], {
    cwd: root,
    timeout: 35000,
    env: { ...process.env, CINGCING_BUILD_DIR: stock },
    stdio: "inherit",
  });
  for (const target of [candidate, fallback])
    cpSync(stock, target, { recursive: true });
  const conversation = new ConversationStore(sql);
  conversation.close();
  new DatabaseSync(sql + ".owner.sqlite").close();
  const oldPid = Number(
    execFileSync(process.execPath, ["-e", "console.log(process.pid)"], {
      timeout: 4000,
    }),
  );
  const site = {
    stage,
    home,
    hostProfile,
    oldRoot,
    retiredRoot,
    backup,
    stateDir,
    candidate,
    fallback,
    initialSchema: 6,
    retiredCandidate: join(stage, "candidate-retired"),
    oldRootId: identity(oldRoot, true),
    oldWorker: oldPid,
    oldContext: oldPid,
    candidateId: identity(candidate, true),
    stateDirId: identity(stateDir, true),
    sqliteId: identity(sql),
    hostPid: process.pid,
    hostProcess: originalProcess(process.pid),
    runtimeId: "offline-worker-outbox",
    loaderHash: sha(readFileSync(loader)),
    manifestHash: sha(readFileSync(join(stock, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(stock, "cli.mjs"))),
  };
  renameSync(oldRoot, retiredRoot);
  await bundleOwnerPair(root, site);
  json(join(stage, "site.json"), site);
  json(join(stage, "artifacts.json"), {
    candidate: inventory(candidate),
    rollback: inventory(fallback),
  });

  const store = new Store(file);
  await store.load();
  const project = createProject({
    id: "worker-fixture",
    name: "Fixture",
    workspacePath: home,
    worktreeId: "fixture-worktree",
    terminalHandle: "fixture-terminal",
    appId: "fixture-app",
    ownerId: "fixture-owner",
    bootstrapStatus: "delivered",
    introductionEstablished: true,
    nextCheckAt: Date.now() + 3600_000,
  });
  const contextService = {
    nodeExecutable,
    projectIds: [project.id],
    status: "ready",
  };
  await store.transact((state) => {
    state.projects.push(project);
    state.contextService = contextService;
  });
  const dispatchId = "ctx_release_notice",
    runId = "run_release",
    taskId = "task_release",
    handle = "worker-release",
    sessionId = "fixture",
    worktreeId = project.worktreeId;
  const observation = {
    dispatch: {
      id: dispatchId,
      runId,
      taskId,
      assigneeHandle: handle,
      assigneePaneKey: "structured-agent-session-fixture:leaf",
      processIncarnation: "structured:" + sessionId,
    },
    worker: { dispatchId, worktreeId },
    projection: {
      dispatchId,
      runId,
      taskId,
      host: { id: "local", kind: "local" },
      workspace: { id: worktreeId },
      stage: { detail: "input_accepted", activity: "working" },
      liveness: { verdict: "live" },
    },
  };
  const failures = [1, 2, 3, 4, 5].map((sequence) => ({
    id: "msg_chaterr_" + sequence,
    sequence,
    type: "escalation",
    from_handle: handle,
    to_handle: "run:" + runId,
    sender_pane_key: null,
    run_id: runId,
    payload: JSON.stringify({
      dispatchId,
      taskId,
      handle,
      sessionId,
      turnOutcome: "failure",
      failureKind: "providerResponseFailed",
      requestId: "request-" + sequence,
    }),
  }));
  const authority = createAuthorityTracker(store);
  const watch = createProjectWorkerWatch({
    store,
    authority,
    adapter: {
      async call(args) {
        assert.ok(["worker-show", "inbox"].includes(args[1]));
        return args[1] === "worker-show" ? observation : { messages: failures };
      },
    },
    onChange() {},
    async sendNotices() {},
    pinTarget: (p) => ({
      id: "owner",
      label: "核心负责人",
      workspacePath: p.workspacePath,
      terminalHandle: p.terminalHandle,
      worktreeId: p.worktreeId,
      harness: p.harness,
    }),
  });
  await watch.register({
    projectId: project.id,
    dispatchId,
    notifyOwner: true,
  });
  watch.stop();
  authority.close();
  const before = store.snapshot();
  assert.equal(before.workerWatches[0].notifyOwner, true);
  assert.equal(before.messages.length, 5);
  const [queued, sending, uncertain, sent, fallbackAttempt] = before.messages;
  Object.assign(sending, { status: "sending", attemptedAt: 11 });
  Object.assign(uncertain, {
    status: "uncertain",
    attemptedAt: 12,
    failedAt: 13,
    errorCode: "TIMEOUT",
  });
  Object.assign(sent, {
    status: "sent",
    attemptedAt: 14,
    sentAt: 15,
    externalId: "old-receipt",
  });
  // An earlier package recorded this exact text. It remains historical.
  sent.text = `子 Agent 原任务 ${dispatchId} 的提供方回合报错。请在 Orca 核对原聊天及任务进展。`;
  json(file, before);
  json(join(stateDir, "credential-intents.json"), { version: 1, keys: {} });

  const stagedGate = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(root, "scripts/stage-owner-pilot.mjs"),
          "verify-rollback-state",
          stage,
        ],
        { encoding: "utf8", timeout: 12000, stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  const initialHash = sha(readFileSync(file));
  if (oldEntry) {
    assert.throws(
      () => checkWorkerOutboxFallback(file, oldEntry),
      /STOP BLOCKED.*Keep the running plugin/,
    );
    const target = join(fallback, "main.mjs");
    const originalPackage = readFileSync(target);
    const receipts = join(stage, "artifacts.json");
    const originalManifest = readFileSync(receipts);
    try {
      writeFileSync(target, readFileSync(oldEntry));
      json(receipts, {
        candidate: inventory(candidate),
        rollback: inventory(fallback),
      });
      assert.throws(
        stagedGate,
        (error) =>
          error.status !== 0 &&
          /STOP BLOCKED.*Stage the matching ordinary fallback package/.test(
            error.stderr,
          ),
      );
    } finally {
      writeFileSync(target, originalPackage);
      writeFileSync(receipts, originalManifest);
    }
  }
  const incompatible = join(stage, "invalid-state.json");
  json(incompatible, {
    ...before,
    messages: [{ ...queued, text: "incompatible fixture" }],
  });
  assert.throws(
    () => checkWorkerOutboxFallback(incompatible, join(fallback, "main.mjs")),
    /rejects the current worker notice ledger/,
  );
  assert.equal(stagedGate().stateSha256, initialHash);
  assert.equal(
    checkWorkerOutboxFallback(file, join(candidate, "main.mjs")).stateSha256,
    initialHash,
  );
  assert.equal(sha(readFileSync(file)), initialHash);
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
  currentBackup(backup, {
    oldWorker: oldPid,
    oldContext: oldPid,
    stableAdministratorInputs: true,
    independentConfigServer: "absent",
  });

  const run = (pluginRoot) =>
    startInstalledLoader({ pluginRoot, loader, executable, home, dir: stage });
  const live = await run(candidate);
  try {
    const result = await started(live);
    assert.equal(result.ownerPilotStartAvailable, true);
    checkRecovered(result, 2, 2);
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 4000,
    })
      .split("\n")
      .map((line) => line.trim().split(/\s+/));
    const ctx = rows.find(
      (row) =>
        Number(row[1]) === live.pid &&
        row.at(-1) === join(candidate, "context-worker.mjs"),
    );
    assert.ok(ctx, "actual candidate's Context worker");
    json(join(stage, "candidate-writer.json"), {
      stage,
      pid: live.pid,
      contextPid: Number(ctx[0]),
      sqliteId: site.sqliteId,
    });
  } finally {
    await live.stop();
  }
  assertRows(fallbackAttempt);
  assert.equal(stagedGate().status, "worker_outbox_compatible");

  // A stopped fixture writer records a separate interrupted claim at the
  // handoff. This leaves every disposition represented at fallback startup.
  const handoff = new Store(file);
  await handoff.load();
  await handoff.transact((state) => {
    const row = state.messages.find((item) => item.id === fallbackAttempt.id);
    assert.equal(row.status, "queued");
    Object.assign(row, { status: "sending", attemptedAt: 16 });
  });

  renameSync(candidate, site.retiredCandidate);
  const offlineHost = join(stage, "offline-host.mjs");
  const offlineSnapshot = join(stage, "offline-snapshot.json");
  writeFileSync(
    offlineHost,
    `
    import childProcess from "node:child_process";
    import { readFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = childProcess.execFileSync;
    childProcess.execFileSync = (file, args, ...options) => {
      if (file !== "/Applications/Orca.app/Contents/Resources/bin/orca")
        return original(file, args, ...options);
      return JSON.stringify({ ok: true, result: args[0] === "status"
        ? { app: { pid: ${process.pid} }, runtime: { runtimeId: ${JSON.stringify(site.runtimeId)} } }
        : args.includes("request") ? { result: JSON.parse(readFileSync(${JSON.stringify(offlineSnapshot)})) }
        : { plugins: [] } });
    };
    syncBuiltinESMExports();
  `,
  );
  execFileSync(
    nodeExecutable,
    [
      "--import",
      offlineHost,
      join(root, "scripts/stage-owner-pilot.mjs"),
      "seal-rollback",
      stage,
    ],
    { timeout: 16000, stdio: "inherit" },
  );
  const ordinary = await run(fallback);
  try {
    const result = await started(ordinary);
    assert.equal(result.ownerPilotStartAvailable, undefined);
    checkRecovered(result, 1, 3);
    json(offlineSnapshot, result);
    const reconciled = JSON.parse(
      execFileSync(
        nodeExecutable,
        [
          "--import",
          offlineHost,
          join(root, "scripts/stage-owner-pilot.mjs"),
          "reconcile",
          stage,
        ],
        { encoding: "utf8", timeout: 12000, stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
    assert.equal(reconciled.sourceIdsPreserved, true);
  } finally {
    await ordinary.stop();
  }
  assertRows({ ...fallbackAttempt, status: "uncertain", attemptedAt: 16 });
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
  console.log(
    "Paired candidate and ordinary fallback preserved the same Core/SQLite ledger and all worker notice dispositions.",
  );

  function currentBackup(dir, extra) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = {};
    for (const name of [
      "state.json",
      "conversations.sqlite",
      "credential-intents.json",
    ]) {
      const bytes = readFileSync(join(stateDir, name));
      writeFileSync(join(dir, name), bytes, { mode: 0o600 });
      files[name] = sha(bytes);
    }
    json(join(dir, "handoff.json"), {
      stage,
      runtimeId: site.runtimeId,
      files,
      ...extra,
    });
  }
  async function started(worker) {
    for (let i = 0; i < 60; i++) {
      const snapshot = await worker.call("snapshot");
      if (snapshot.result?.worker.startup === "complete")
        return snapshot.result;
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    throw Error("Worker did not complete fixture startup");
  }
  function checkRecovered(snapshot, queued, uncertain) {
    assert.deepEqual(snapshot.projects[0].workerWatch.delivery, {
      queued,
      sending: 0,
      uncertain,
      sent: 1,
      cancelled: 0,
    });
  }
  function assertRows(expectedAttempt) {
    const state = readJson(file);
    assert.equal(identity(sql), site.sqliteId);
    assert.deepEqual(state.workerWatches, before.workerWatches);
    assert.deepEqual(state.messages, [
      queued,
      { ...sending, status: "uncertain" },
      uncertain,
      sent,
      expectedAttempt,
    ]);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
