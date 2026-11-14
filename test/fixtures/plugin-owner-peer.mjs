// Explicit fake shutdown/evidence assembly for local ownership tests, not proof
// that production writers, credentials or WS resources have drained.
import net from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../../src/plugin-owner.mjs";
const send = (value) =>
  parentPort ? parentPort.postMessage(value) : process.send?.(value);
const finish = () => (parentPort ? parentPort.close() : process.disconnect());
let owner,
  domain,
  qualification,
  shutdown,
  received = 0;
const captured = [];
async function initialize(input) {
  if (input.mode === "idle") {
    send({ type: "ready" });
    return;
  }
  const platform = {},
    migration = {};
  const r = createOwnerDomainResolver({
    verifyPlatformEvidence: (v) => v === platform,
    verifyMigrationEvidence: (v) => v === migration,
  });
  domain = await r.resolveOwnerDomain({
    namespaceOwnerRoot: input.namespace,
    stateDirectory: input.actual,
  });
  qualification = r.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  const step = (name) => {
    if (input.failHook === name) throw Error("PRIVATE");
  };
  shutdown = {
    stopAdmission() {
      step("stopAdmission");
    },
    async drainOwnedWork() {
      step("drainOwnedWork");
    },
    async stopWsAndConfirm() {
      step("stopWsAndConfirm");
    },
    async persistFinalFacts() {
      step("persistFinalFacts");
    },
    async sealAndDrain() {
      step("sealAndDrain");
    },
    assertReleaseReady() {
      step("assertReleaseReady");
    },
  };
  if (input.oddHook) {
    shutdown[input.oddHook] = () => {
      if (input.result === "sync") return undefined;
      if (input.result === "json") return { stopped: true };
      if (input.result === "sync-promise")
        return Promise.reject(Error("PRIVATE"));
      if (input.result === "getter")
        return Object.defineProperty(Promise.reject(Error("PRIVATE")), "then", {
          get() {
            throw Error("PRIVATE");
          },
        });
      return Promise.resolve(true);
    };
  }
  if (input.capture) {
    const original = net.createServer;
    net.createServer = (...args) => {
      const s = original(...args);
      captured.push(s);
      return s;
    };
  }
  send({ type: "ready" });
}
async function command(input) {
  if (++received > 64) throw Error();
  if (input.command === "acquire") {
    try {
      owner = await acquirePluginOwner({ domain, qualification, shutdown });
      send({ type: "result", status: "owned" });
    } catch (e) {
      send({ type: "result", status: "refused", code: e.code });
    }
  } else if (input.command === "close") {
    try {
      await owner.close();
      send({ type: "closed" });
    } catch (e) {
      send({ type: "close_failed", code: e.code });
    }
  } else if (input.command === "assert") {
    try {
      owner.assertActive();
      send({ type: "active" });
    } catch (e) {
      send({ type: "inactive", code: e.code });
    }
  } else if (input.command === "error") {
    captured[0].emit("error", Error("PRIVATE"));
    send({ type: "injected" });
  } else if (input.command === "raw-close") {
    captured[0].once("close", () => send({ type: "raw_closed" }));
    captured[0].close();
  } else if (input.command === "exit") finish();
  else throw Error();
}
const onCommand = (input) => {
  void command(input).catch(() => send({ type: "fixture_failed" }));
};
if (parentPort) {
  parentPort.on("message", onCommand);
  void initialize(workerData).catch(() => send({ type: "fixture_failed" }));
} else
  process.once("message", (input) => {
    process.on("message", onCommand);
    void initialize(input).catch(() => send({ type: "fixture_failed" }));
  });
