// Offline rehearsal against explicitly prepared private COPIES. No live paths
// or database restore operations are accepted by this command.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  constants,
  copyFile,
  lstat,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/core.mjs";
const [folder] = process.argv.slice(2);
const root = await realpath(folder);
if (
  !/^\/private\/tmp\/cingcing-pilot-cutover-[\w.-]+$/.test(root) ||
  (await lstat(root)).mode % 512 !== 0o700 ||
  (await lstat(root)).uid !== process.getuid()
)
  throw Error("Expected the owner-only rehearsal directory");
const migration = join(root, "migration");
assert.equal(await realpath(migration), migration);
const oldWorker = join(root, "v5-package/context-worker.mjs");
const newWorker = join(root, "candidate/context-worker.mjs");
const fallbackWorker = join(root, "rollback/context-worker.mjs");
const digest = (v) => createHash("sha256").update(v).digest("hex");
assert.equal(
  digest(await readFile(newWorker)),
  digest(await readFile(fallbackWorker)),
);
function scan(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(
      db.prepare("PRAGMA integrity_check").get().integrity_check,
      "ok",
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const tables = {};
    for (const { name } of db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all()) {
      const quoted = '"' + name.replaceAll('"', '""') + '"';
      const statement = db.prepare("SELECT * FROM " + quoted);
      statement.setReadBigInts(true);
      const rows = statement
        .all()
        .map((row) =>
          digest(
            JSON.stringify(row, (_, value) =>
              typeof value === "bigint" ? { integer: value.toString() } : value,
            ),
          ),
        )
        .sort();
      tables[name] = {
        count: rows.length,
        digest: digest(JSON.stringify(rows)),
      };
    }
    return { version, tables };
  } finally {
    db.close();
  }
}
function worker(entry) {
  const child = fork(entry, [], {
    execPath: process.execPath,
    execArgv: [],
    env: { LANG: "C", PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const ended = once(child, "exit");
  let initialized = false;
  async function call(action, args) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer);
        child.off("message", receive);
        child.off("close", exit);
        fn(value);
      };
      function receive(msg) {
        if (msg?.id !== id) return;
        if (action === "init" && !msg.error) initialized = true;
        finish(
          msg.error ? reject : resolve,
          msg.error ? Error(msg.error.code) : msg.result,
        );
      }
      const exit = () =>
        finish(reject, Error("worker exited during " + action));
      const timer = setTimeout(
        () => finish(reject, Error("timeout during " + action)),
        15000,
      );
      child.on("message", receive);
      child.once("close", exit);
      child.send({ id, action, args }, (err) => {
        if (err) finish(reject, err);
      });
    });
  }
  async function stop() {
    try {
      if (child.connected && initialized) await call("close", {});
      else if (child.connected) child.disconnect(); // Failed init has no control endpoint.
    } finally {
      // The child disconnects its own IPC after acknowledging close.
      // A competing disconnect here can strand ChildProcess.close on Node 25.
      const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
      try {
        const [code] = await ended;
        assert.equal(code, 0);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { call, stop };
}
async function use(entry, fn) {
  const w = worker(entry);
  try {
    return await fn(w);
  } finally {
    await w.stop();
  }
}
const file = join(migration, "candidate.sqlite"),
  coreFile = join(migration, "candidate-state.json");
await copyFile(
  join(migration, "before-conversations.sqlite"),
  file,
  constants.COPYFILE_EXCL,
);
await copyFile(
  join(migration, "before-state.json"),
  coreFile,
  constants.COPYFILE_EXCL,
);
const before = scan(file);
assert.equal(before.version, 5);
const original = JSON.parse(await readFile(coreFile));
const core = new Store(coreFile);
await core.load();
const id = original.projects[0].id;
const source = "synthetic-cutover-" + randomUUID();
const scope = {
  projectId: "synthetic-cutover",
  channelId: "private:cutover",
  agentId: "owner",
};
const input = {
  sourceKey: source,
  actorId: "synthetic",
  targetAgentId: "owner",
  body: "offline migration fixture",
};
let receipt;
await use(newWorker, async (w) => {
  await w.call("init", { databasePath: file });
  const migrated = scan(file);
  assert.equal(migrated.version, 6);
  for (const [name, rows] of Object.entries(before.tables))
    assert.deepEqual(migrated.tables[name], rows, name);
  assert.deepEqual(
    Object.keys(migrated.tables).filter((k) => !(k in before.tables)),
    ["managed_restricted_logins"],
  );
  await use(fallbackWorker, async (other) => {
    await assert.rejects(
      other.call("init", { databasePath: file }),
      /context_control_failed/,
    );
  });
  await w.call("registerAgent", {
    projectId: scope.projectId,
    agentId: "owner",
  });
  await w.call("registerChannel", {
    projectId: scope.projectId,
    channelId: scope.channelId,
    kind: "private",
    mainAgentId: "owner",
  });
  receipt = await w.call("append", { scope, input });
  assert.equal(receipt.duplicate, false);
  await core.transact((s) => {
    s.messages.push({
      id: source,
      projectId: id,
      direction: "inbound",
      kind: "message",
      status: "received",
      text: input.body,
      source: { messageId: source },
    });
    for (const status of ["queued", "uncertain"])
      s.deliveries.push({
        id: source + "-" + status,
        projectId: id,
        kind: "message",
        status,
        source: { messageId: source },
        text: input.body,
        contextRecord: receipt,
      });
  });
});
const atHandoff = scan(file);
const handoffCore = await readFile(coreFile);
await use(oldWorker, (w) =>
  assert.rejects(
    w.call("init", { databasePath: file }),
    /context_control_failed/,
  ),
);
assert.deepEqual(scan(file), atHandoff);
await use(fallbackWorker, async (w) => {
  await w.call("init", { databasePath: file });
  assert.deepEqual(await w.call("append", { scope, input }), {
    ...receipt,
    duplicate: true,
  });
});
assert.deepEqual(scan(file), atHandoff);
const reopened = new Store(coreFile);
await reopened.load();
const state = reopened.snapshot();
for (const k of ["projects", "events", "decisions", "messages", "deliveries"]) {
  assert.deepEqual(state[k].slice(0, original[k].length), original[k], k);
}
assert.deepEqual(
  state.deliveries.slice(-2).map((d) => d.status),
  ["queued", "uncertain"],
);
assert.equal(state.messages.at(-1).id, source);
assert.deepEqual(await readFile(coreFile), handoffCore);
// Independently generate an empty v5 ledger for the separate real-host run.
// The production-shaped copy above never goes into that host.
const labDB = join(root, "home/.local/share/cingcing/conversations.sqlite");
try {
  await lstat(labDB);
  throw Error("Rehearsal ledger already exists");
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
await use(oldWorker, (w) => w.call("init", { databasePath: labDB }));
assert.equal(scan(labDB).version, 5);
const result = {
  oldSchema: before.version,
  newSchema: atHandoff.version,
  originalTablesPreserved: Object.keys(before.tables).length,
  originalProjects: original.projects.length,
  originalMessages: original.messages.length,
  originalDeliveries: original.deliveries.length,
  competingWorkerRefused: true,
  oldWorkerRefusedV6: true,
  postCutoverReceiptRetained: true,
  postCutoverQueuedAndUncertainRetained: true,
  duplicateReturnsOriginalMessageAndTask: true,
};
await writeFile(
  join(migration, "result.json"),
  JSON.stringify(result, null, 2),
  { flag: "wx", mode: 0o600 },
);
console.log(JSON.stringify(result));
