// Exercise seal-rollback and reconcile on disposable files. No plugin is loaded.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  identity,
  loader,
  originalProcess,
  sha,
} from "./release/owner-pilot-site.mjs";

const [release, v5Backup] = process.argv.slice(2);
const script = fileURLToPath(
  new URL("./stage-owner-pilot.mjs", import.meta.url),
);
const dir = mkdtempSync(join(realpathSync(tmpdir()), "cingcing-refresh-"));
const json = (path, value) =>
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const results = [];
try {
  for (const entered of [false, true]) {
    const stage = join(dir, entered ? "v6" : "v5");
    const stateDir = join(stage, "state"),
      retiredRoot = join(stage, "retired-old");
    const hostProfile = join(stage, "local-profile"),
      backup = join(stage, "stopped-backup");
    for (const d of [
      stateDir,
      retiredRoot,
      backup,
      join(hostProfile, "plugins-data"),
    ])
      mkdirSync(d, { recursive: true, mode: 0o700 });
    const fallback = join(stage, "rollback"),
      retiredCandidate = join(stage, "retired-pilot");
    cpSync(join(release, "candidate"), retiredCandidate, { recursive: true });
    cpSync(join(release, "rollback"), fallback, { recursive: true });
    copyFileSync(
      join(release, "artifacts.json"),
      join(stage, "artifacts.json"),
    );
    const file = join(stateDir, "conversations.sqlite");
    copyFileSync(v5Backup, file);
    writeFileSync(file + ".owner.sqlite", "");
    const core = { messages: [], deliveries: [], decisions: [], events: [] };
    json(join(backup, "state.json"), core);
    const exited = () => {
      const r = spawnSync("/usr/bin/true");
      assert.equal(r.status, 0);
      return r.pid;
    };
    const spec = {
      stage,
      stateDir,
      retiredRoot,
      hostProfile,
      backup,
      fallback,
      retiredCandidate,
      oldRoot: join(stage, "old"),
      candidate: join(stage, "candidate"),
      stateDirId: identity(stateDir, true),
      oldRootId: identity(retiredRoot, true),
      candidateId: identity(retiredCandidate, true),
      sqliteId: identity(file),
      hostPid: process.pid,
      hostProcess: originalProcess(process.pid),
      loaderHash: sha(readFileSync(loader)),
      runtimeId: "synthetic",
      oldWorker: exited(),
      oldContext: exited(),
    };
    json(join(stage, "site.json"), spec);
    writeFileSync(
      join(hostProfile, "plugins-data/audit.log"),
      ["attempt", "ok"]
        .map((outcome) =>
          JSON.stringify({
            actor: "plugin:local.cingcing",
            method: "secrets.set",
            summary: "fixture",
            outcome,
          }),
        )
        .join("\n"),
    );
    if (entered) {
      json(join(stage, "candidate-attempt.json"), { pid: spec.oldWorker });
      json(join(stage, "candidate-writer.json"), {
        stage,
        sqliteId: spec.sqliteId,
        pid: exited(),
        contextPid: exited(),
      });
      const store = new ConversationStore(file);
      try {
        const scope = {
          projectId: "refresh-check",
          channelId: "private:refresh-check",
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
          sourceKey: "refresh-input",
          actorId: "synthetic",
          targetAgentId: "owner",
          body: "synthetic",
        });
        core.messages.push({
          id: "refresh-input",
          projectId: scope.projectId,
          status: "received",
          source: { messageId: receipt.messageId },
        });
        for (const status of ["queued", "uncertain"])
          core.deliveries.push({
            id: "refresh-" + status,
            projectId: scope.projectId,
            status,
            source: { taskId: receipt.taskId },
          });
      } finally {
        store.close();
      }
    }
    json(join(stateDir, "state.json"), core);
    // The tested commands can only query a stopped host and an ordinary snapshot.
    const stub = join(stage, "host-observations.mjs");
    writeFileSync(
      stub,
      `import cp from 'node:child_process';import{syncBuiltinESMExports}from'node:module';
      const run=cp.execFileSync; cp.execFileSync=(exe,args,...rest)=>{
        if(exe!=="/Applications/Orca.app/Contents/Resources/bin/orca")return run(exe,args,...rest);
        let result;if(args[0]==="status")result={app:{pid:${process.pid}},runtime:{runtimeId:"synthetic"}};
        else if(args[0]==="plugin"&&args[1]==="list")result={plugins:[]};
        else if(args[1]==="dev"&&args[2]==="request"&&args[4]==="snapshot")result={result:{worker:{startup:"complete"}}};
        else throw Error("Unexpected host call");
        return JSON.stringify({ok:true,result});
      };syncBuiltinESMExports();`,
    );
    const action = (name) =>
      execFileSync(process.execPath, ["--import", stub, script, name, stage], {
        encoding: "utf8",
        stdio: "pipe",
      });
    action("seal-rollback");
    const report = JSON.parse(action("reconcile"));
    assert.deepEqual(report, {
      schema: entered ? 6 : 5,
      sameFile: true,
      sourceIdsPreserved: true,
      postCutoverCoreMessages: entered ? 1 : 0,
      handoffQueued: entered ? 1 : 0,
      handoffUncertain: entered ? 1 : 0,
    });
    results.push(report);
  }
  console.log(
    JSON.stringify(
      {
        test: "private ledger copies; host observations simulated; no plugin activated",
        results,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
