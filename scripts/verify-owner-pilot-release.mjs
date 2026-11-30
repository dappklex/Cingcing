// Same production wrappers and stopped-state commands as the release, with an
// installed worker loader, private synthetic data, and a simulated host policy.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";
import {
  identity,
  loader,
  originalProcess,
  sha,
} from "./release/owner-pilot-site.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { Store } from "../src/core.mjs";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [prior, stock, node, v5Package] = process.argv.slice(2);
assert.ok(prior?.startsWith("/private/tmp/cingcing-pilot-cutover-"));
assert.equal(process.versions.electron !== undefined, true);
const output = mkdtempSync("/private/tmp/cingcing-owner-release-gates-");
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const json = (path, obj) =>
  writeFileSync(path, JSON.stringify(obj), { mode: 0o600 });
async function oldLedger(file) {
  const child = fork(join(prior, "v5-package/context-worker.mjs"), [], {
    execPath: node,
    execArgv: [],
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const end = once(child, "exit");
  try {
    for (const [id, action, args] of [
      ["init", "init", { databasePath: file }],
      ["close", "close", {}],
    ]) {
      const reply = once(child, "message");
      child.send({ id, action, args });
      assert.ok((await reply)[0].result);
    }
    assert.equal((await end)[0], 0);
    return child.pid;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
function inventory(folder) {
  const names = execFileSync("/usr/bin/find", [folder, "-type", "f"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  return Object.fromEntries(
    names.sort().map((p) => [p.slice(folder.length + 1), sha(readFileSync(p))]),
  );
}
for (const mode of ["unstarted-v5", "entered-v6"]) {
  const stage = join(output, mode),
    home = join(stage, "home"),
    stateDir = join(home, ".local/share/cingcing");
  const hostProfile = join(stage, "profile"),
    oldRoot = join(stage, "original"),
    candidate = join(stage, "candidate"),
    fallback = join(stage, "rollback");
  for (const folder of [stateDir, join(hostProfile, "plugins-data"), oldRoot])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  cpSync(stock, candidate, { recursive: true });
  cpSync(stock, fallback, { recursive: true });
  // Feed only the two scoped fake projects; never load a production Core dump.
  const state = JSON.parse(
    readFileSync(
      join(prior, "home/.local/share/cingcing/state.json"),
      "utf8",
    ).replaceAll(join(prior, "home"), home),
  );
  state.contextService.nodeExecutable = node;
  json(join(stateDir, "state.json"), state);
  writeFileSync(join(oldRoot, "cli.mjs"), readFileSync(join(stock, "cli.mjs")));
  const file = join(stateDir, "conversations.sqlite"),
    oldPID = await oldLedger(file);
  const retiredRoot = join(stage, "old-retired");
  const site = {
    stage,
    home,
    hostProfile,
    oldRoot,
    retiredRoot,
    oldRootId: identity(oldRoot, true),
    oldWorker: oldPID,
    oldContext: oldPID,
    candidate,
    candidateId: identity(candidate, true),
    retiredCandidate: join(stage, "candidate-retired"),
    fallback,
    backup: join(stage, "stopped-backup"),
    stateDir,
    stateDirId: identity(stateDir, true),
    sqliteId: identity(file),
    hostPid: process.pid,
    hostProcess: originalProcess(process.pid),
    runtimeId: "fixture-runtime",
    loaderHash: sha(readFileSync(loader)),
    manifestHash: sha(readFileSync(join(stock, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(stock, "cli.mjs"))),
  };
  const p = state.projects.find((p) => p.id === "pilot-lab"),
    d = state.messages.find(
      (m) =>
        m.source?.value?.decisionId === "e9b86a3d-495f-4114-9b3e-8cc4eb794881",
    );
  site.scopeDigest = sha(
    JSON.stringify([
      p.id,
      p.appId,
      p.ownerId,
      d.source.chatId,
      p.bindingRevision ?? 0,
    ]),
  );
  json(join(stage, "site.json"), site);
  writeFileSync(
    join(hostProfile, "plugins-data/audit.log"),
    ["attempt", "ok"]
      .map((outcome) =>
        JSON.stringify({
          actor: "plugin:local.cingcing",
          method: "secrets.set",
          summary: "key=fixture-only",
          outcome,
        }),
      )
      .join("\n"),
  );
  for (const [entry, folder] of [
    ["owner-pilot-entry", candidate],
    ["owner-pilot-fallback", fallback],
  ])
    await build({
      absWorkingDir: root,
      entryPoints: [`scripts/release/${entry}.mjs`],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: join(folder, "main.mjs"),
      define: { __CINGCING_OWNER_SITE__: JSON.stringify(site) },
      banner: {
        js: "import{createRequire as _r}from'node:module';import{fileURLToPath as _p}from'node:url';import{dirname as _d}from'node:path';const require=_r(import.meta.url),__filename=_p(import.meta.url),__dirname=_d(__filename);",
      },
    });
  mkdirSync(join(fallback, "v5"));
  for (const name of [
    "main.mjs",
    "context-worker.mjs",
    "feishu-ws-worker.mjs",
    "cli.mjs",
  ])
    cpSync(join(v5Package, name), join(fallback, "v5", name));
  json(join(stage, "artifacts.json"), {
    candidate: inventory(candidate),
    rollback: inventory(fallback),
  });
  const mock = join(stage, "cli-observations.mjs");
  writeFileSync(
    mock,
    `import cp from 'node:child_process';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
    const original=cp.execFileSync;cp.execFileSync=(exe,args,...rest)=>exe!=="/Applications/Orca.app/Contents/Resources/bin/orca"
      ?original(exe,args,...rest):JSON.stringify({ok:true,result:args[0]==="status"?{app:{pid:${process.pid}},runtime:{runtimeId:"fixture-runtime"}}:
      args.includes("request")?{result:JSON.parse(fs.readFileSync(${JSON.stringify(join(stage, "mock-snapshot.json"))}))}:{plugins:[]}});syncBuiltinESMExports();`,
  );
  const action = (name, ...args) =>
    execFileSync(
      node,
      [
        "--import",
        mock,
        join(root, "scripts/stage-owner-pilot.mjs"),
        name,
        stage,
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );
  const start = (pluginRoot) =>
    startInstalledLoader({ pluginRoot, loader, executable, home, dir: stage });
  await assert.rejects(start(candidate), /retired|archived|ENOENT/i);
  renameSync(oldRoot, retiredRoot);
  if (mode === "entered-v6") {
    action(
      "seal",
      "--stable-administrator-inputs",
      "--no-independent-config-server",
    );
    const live = await start(candidate);
    try {
      let result;
      for (let i = 0; i < 60; i++) {
        result = (await live.call("snapshot")).result;
        if (result?.worker?.startup === "complete") break;
        await new Promise((r) => setTimeout(r, 75));
      }
      assert.equal(result?.ownerPilotStartAvailable, true);
      const ps = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
        encoding: "utf8",
      });
      const found = ps
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .find(
          (r) =>
            Number(r[1]) === live.pid &&
            r.at(-1) === join(candidate, "context-worker.mjs"),
        );
      assert.ok(found);
      json(join(stage, "mock-snapshot.json"), result);
      const writer = JSON.parse(action("record-candidate"));
      assert.equal(writer.pid, live.pid);
      assert.equal(writer.contextPid, Number(found[0]));
    } finally {
      await live.stop();
    }
    // Single stopped-copy fixture writer provides new durable receipts after
    // the real v6 activation. Previous desktop evidence covers original ingress.
    const store = new ConversationStore(file);
    const scope = {
      projectId: "ordinary-lab",
      channelId: "private:release",
      agentId: "owner",
    };
    store.registerAgent({ projectId: scope.projectId, agentId: "owner" });
    store.registerChannel({
      projectId: scope.projectId,
      channelId: scope.channelId,
      kind: "private",
      mainAgentId: "owner",
    });
    const receipt = store.append(scope, {
      sourceKey: "new-cutover-source",
      actorId: "lab-owner",
      targetAgentId: "owner",
      body: "synthetic",
    });
    store.close();
    const core = new Store(join(stateDir, "state.json"));
    await core.load();
    await core.transact((s) => {
      s.messages.push({
        id: "new-core-id",
        projectId: scope.projectId,
        kind: "message",
        direction: "inbound",
        status: "received",
        text: "synthetic",
        source: { messageId: "new-cutover-source" },
      });
      for (const status of ["queued", "uncertain"])
        s.deliveries.push({
          id: "retained-" + status,
          projectId: scope.projectId,
          kind: "message",
          status,
          text: "synthetic",
          source: { messageId: "new-cutover-source" },
          contextRecord: receipt,
        });
    });
  } else assert.equal(existsSync(join(stage, "candidate-attempt.json")), false);
  await assert.rejects(start(fallback));
  renameSync(candidate, site.retiredCandidate);
  action("seal-rollback");
  const receipt = JSON.parse(
    readFileSync(join(stage, "postpilot-backup/handoff.json")),
  );
  assert.equal(receipt.attempted, mode === "entered-v6");
  assert.equal(receipt.schema, mode === "entered-v6" ? 6 : 5);
  const ordinary = await start(fallback);
  try {
    for (let i = 0; i < 60; i++) {
      const snap = await ordinary.call("snapshot");
      assert.equal(snap.result?.ownerPilotStartAvailable, undefined);
      if (snap.result?.worker.startup === "complete") {
        json(join(stage, "mock-snapshot.json"), snap.result);
        break;
      }
      await new Promise((r) => setTimeout(r, 75));
    }
    assert.equal(
      (await ordinary.call("inspect-owner-pilot")).error.code,
      "unknown_method",
    );
    assert.equal(identity(file), site.sqliteId);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        db.prepare("PRAGMA user_version").get().user_version,
        receipt.schema,
      );
    } finally {
      db.close();
    }
    console.log(mode, action("reconcile").toString().trim());
  } finally {
    await ordinary.stop();
  }
  const reopened = await start(fallback);
  await reopened.stop();
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
}
console.log("Verified private release gates:", output);
