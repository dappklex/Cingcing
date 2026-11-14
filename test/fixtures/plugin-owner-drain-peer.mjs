// Test-only composition: fake qualification/SDK, actual Owner/Store/Node Worker.
// This is not production credential/WS qualification or remote receipt proof.
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../../src/plugin-owner.mjs";
import { createPluginWriteGate } from "../../src/plugin-write-gate.mjs";
import { createPluginWsRegistry } from "../../src/plugin-ws-registry.mjs";
import { createFeishuWsHost } from "../../src/feishu-ws-host.mjs";
import { Store } from "../../src/core.mjs";
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const send = (value) => process.send?.(value);
let owner,
  store,
  gate,
  registry,
  host,
  writeRelease,
  terminationRelease,
  frames = 0,
  mode;
async function initialize(input) {
  mode = input.mode;
  gate = createPluginWriteGate();
  registry = createPluginWsRegistry();
  const platform = {},
    migration = {},
    resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (v) => v === platform,
      verifyMigrationEvidence: (v) => v === migration,
    });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: input.namespace,
    stateDirectory: input.actual,
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  store = new Store(join(input.actual, "state.json"), { writeGate: gate });
  await store.load();
  const shutdown = {
    stopAdmission() {
      gate.beginDrain();
    },
    async drainOwnedWork() {
      send({ type: "stage", stage: "writes" });
      await gate.drain();
    },
    async stopWsAndConfirm() {
      send({ type: "stage", stage: "ws" });
      await registry.stopAndConfirm();
    },
    async persistFinalFacts() {
      send({ type: "stage", stage: "final" });
      await store.transact((s) => s.events.push({ id: "final" }));
    },
    async sealAndDrain() {
      await gate.sealAndDrain();
    },
    assertReleaseReady() {
      if (!gate.isSealed() || !registry.isStopped())
        throw Error("fixture not drained");
    },
  };
  owner = await acquirePluginOwner({ domain, qualification, shutdown });
  terminationRelease = deferred();
  host = createFeishuWsHost({
    runId: "offline-composition",
    generation: 1,
    startTimeoutMs: 3000,
    disposalTimeoutMs: mode === "ws-failed" ? 100 : 10000,
    workerFactory(entry, options) {
      const worker = new Worker(
        new URL("./feishu-ws-isolated.mjs", import.meta.url),
        {
          ...options,
          workerData: {
            scenario: "normal",
            marker: join(input.actual, "marker"),
          },
        },
      );
      const original = worker.terminate.bind(worker);
      worker.once("exit", () =>
        send({ type: "stage", stage: "actual-worker-exit" }),
      );
      worker.terminate =
        mode === "ws-failed"
          ? () => Promise.resolve(0)
          : () => {
              void original();
              return terminationRelease.promise;
            };
      return worker;
    },
  });
  registry.track(host);
  await host.start({
    appId: "fake-app",
    appSecret: "FAKE_SECRET_ONLY_IPC",
    botId: "fake-bot",
  });
  if (mode === "normal") {
    writeRelease = deferred();
    const entered = deferred();
    const writing = store.transact(async (s) => {
      entered.resolve();
      await writeRelease.promise;
      s.events.push({ id: "owned" });
    });
    void writing.catch(() => {});
    await entered.promise;
  } else if (mode === "write-failed") {
    await store
      .transact(() => {
        throw Error("PRIVATE");
      })
      .catch(() => {});
  }
  send({ type: "ready" });
}
async function command(input) {
  if (input.command === "init") {
    await initialize(input);
    return;
  }
  if (input.command === "close") {
    const closing = owner.close();
    send({ type: "closing" });
    void closing.then(
      () => send({ type: "closed" }),
      () => send({ type: "refused", code: "owner_cleanup_unconfirmed" }),
    );
    return;
  }
  if (input.command === "write-release") {
    writeRelease.resolve();
    send({ type: "released-write" });
    return;
  }
  if (input.command === "termination-release") {
    terminationRelease.resolve(0);
    send({ type: "released-termination" });
    return;
  }
  if (input.command === "late") {
    let code;
    try {
      await store.transact((s) => s.events.push({ id: "late" }));
      code = "unexpected";
    } catch (e) {
      code = e.code;
    }
    send({
      type: "late",
      code,
      events: store.snapshot().events.map((e) => e.id),
    });
    return;
  }
  if (input.command === "facts") {
    let admission;
    try {
      gate.assertAdmission();
      admission = "active";
    } catch (e) {
      admission = e.code;
    }
    send({
      type: "facts",
      admission,
      sealed: gate.isSealed(),
      stopped: registry.isStopped(),
      evidence: host.getDisposalEvidence(),
    });
    return;
  }
  throw Error("unsupported fixture command");
}
process.on("message", (input) => {
  if (++frames > 32 || Buffer.byteLength(JSON.stringify(input)) > 4096)
    process.exit(2);
  void command(input).catch(() => {
    send({ type: "fixture-error" });
  });
});
