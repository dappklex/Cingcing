import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixture, deferred } from "./plugin-atomic-fixture.mjs";
import { FeishuConnection } from "../../src/feishu.mjs";
import { claimAtomicManagedComposition } from "../../src/main.mjs";
import { startContextProcess, claimContextAuthorityService } from "../../src/context-process.mjs";
import { Worker } from "node:worker_threads";
async function run({ base, kind }) {
  const f = await fixture(null, { base });
  if (["managed-association-swap", "managed-association-close"].includes(kind)) {
    await f.seed();
    let actualService;
    const instance = await f.start({ contextFactory: async (args) => {
      actualService = await startContextProcess(args);
      return actualService;
    } }).ready;
    await instance.recovery;
    await f.handlers.get("context-service")({ nodeExecutable: process.execPath, projectIds: ["p"] });
    const original = instance.store,
      c = claimAtomicManagedComposition({ runtime: instance.runtime,
        store: original, service: instance.runtime.contextJournal.service });
    const before = c.snapshot().settings.dailyBudget;
    let closing;
    await assert.rejects(c.transact((draft) => {
      draft.settings.dailyBudget = 733;
      if (kind === "managed-association-swap") instance.runtime.store = new Proxy(original, {});
      else closing = f.handle.close();
    }));
    instance.runtime.store = original;
    assert.throws(() => c.snapshot());
    await assert.rejects(closing ?? f.handle.close());
    assert.equal(JSON.parse(await fs.readFile(join(f.domain.actualRoot, "state.json"), "utf8")).settings.dailyBudget, before);
    // Close ONLY the captured context fixture resource and join its genuine
    // acknowledged ChildProcess-close proof before the parent removes files.
    // Failed Store/Owner state still retains its listeners until this peer dies.
    await actualService.close();
    await claimContextAuthorityService(actualService).physical;
    return { ok: true, close: "retained", contextClosed: true, ports: f.domain.ports };
  }
  if (kind.startsWith("registration-invalid-")) {
    const original = f.host.panels.handle,
      issue = f.config.issueBootstrapProof;
    let owner,
      closing,
      registrations = 0,
      disposed = 0;
    f.config.issueBootstrapProof = (value) => {
      owner = value;
      return issue(value);
    };
    f.host.panels.handle = function (...args) {
      registrations++;
      original.apply(this, args);
      closing = owner.close();
      switch (kind.slice("registration-invalid-".length)) {
        case "missing":
          return undefined;
        case "async":
          return Promise.reject(Error("FAKE-PRIVATE-REGISTRATION"));
        case "bad-dispose":
          return { dispose: true };
        case "throw":
          return {
            dispose() {
              disposed++;
              throw Error("FAKE-PRIVATE-DISPOSAL");
            },
          };
        case "nonvoid":
          return {
            dispose() {
              disposed++;
              return true;
            },
          };
        case "rejected":
          return {
            dispose() {
              disposed++;
              return Promise.reject(Error("FAKE-PRIVATE-DISPOSAL"));
            },
          };
      }
    };
    const handle = f.start(),
      ready = await handle.ready.then(
        () => "accepted",
        () => "refused",
      ),
      close = await closing.then(
        () => "released",
        () => "retained",
      );
    return {
      ok: true,
      ready,
      close,
      registrations,
      disposed,
      ports: f.domain.ports,
    };
  }
  if (kind.startsWith("context-invalid-")) {
    const store = await f.seed();
    await store.transact((s) => {
      s.projects[0].status = "paused";
    });
    const result = deferred(),
      entered = deferred(),
      live = deferred(),
      exited = deferred();
    let worker,
      exitObserved = false,
      closeCalls = 0;
    const handle = f.start({
      contextFactory() {
        worker = new Worker(
          "const {parentPort}=require('node:worker_threads');setInterval(()=>{},1000);parentPort.postMessage('ready');",
          { eval: true, env: {} },
        );
        worker.once("message", () => live.resolve());
        worker.once("exit", () => {
          exitObserved = true;
          exited.resolve();
        });
        entered.resolve();
        return result.promise;
      },
    });
    const instance = await handle.ready;
    await instance.recovery;
    const starting = f.handlers.get("context-service")({
      nodeExecutable: process.execPath,
      projectIds: ["p"],
    });
    void starting.catch(() => {});
    await entered.promise;
    await live.promise;
    const closing = handle.close().then(
      () => "released",
      () => "retained",
    );
    const value = kind.slice("context-invalid-".length);
    result.resolve(
      value === "undefined"
        ? undefined
        : value === "null"
          ? null
          : {
              endpoint: "http://127.0.0.1:1",
              control: value === "bad-control" ? null : async () => {},
              close:
                value === "bad-close"
                  ? null
                  : async () => {
                      closeCalls++;
                      if (value === "valid") {
                        await worker.terminate();
                        await exited.promise;
                      }
                      if (value === "unknown-close") return true;
                    },
            },
    );
    const request = await starting.then(
        () => "accepted",
        () => "refused",
      ),
      close = await closing,
      exitAtClose = exitObserved,
      threadIdAtClose = worker.threadId;
    await worker.terminate();
    await exited.promise;
    return {
      ok: true,
      close,
      request,
      exitAtClose,
      threadIdAtClose,
      cleanupExited: exitObserved,
      closeCalls,
      ports: f.domain.ports,
    };
  }
  let thenCalls = 0;
  if (kind === "rpc-receipt" || kind === "rpc-consent") {
    const original = f.host.host.call;
    f.host.host.call = function (name, args) {
      if (name !== "secrets.set") return original(name, args);
      f.counts.set++;
      if (kind === "rpc-consent")
        return Promise.reject(
          Object.assign(Error("FAKE-PRIVATE"), { code: "consent_required" }),
        );
      const receipt = { accepted: true },
        result = Promise.resolve(receipt);
      receipt.then = (resolve) => {
        thenCalls++;
        resolve({ ok: true });
      };
      return result;
    };
  }
  const options = {};
  if (kind === "context-fault") {
    await f.seed();
    options.contextFactory = async () => ({
      endpoint: "http://127.0.0.1:1",
      async control() {},
      async close() {
        return true;
      },
    });
  }
  if (kind === "nonisolated") {
    await f.seed();
    f.config.connectionFactory = () => ({
      wsHost: null,
      connection: Object.create(FeishuConnection.prototype),
    });
  }
  const handle = f.start(options),
    instance = await handle.ready;
  await instance.recovery;
  if (kind === "context-fault" || kind === "nonisolated") {
    if (kind === "context-fault")
      await f.handlers.get("context-service")({
        nodeExecutable: process.execPath,
        projectIds: ["p"],
      });
    let close = "released";
    try {
      await handle.close();
    } catch {
      close = "retained";
    }
    assert.equal(close, "retained");
    if (kind === "nonisolated") assert.equal(f.counts.workers, 0);
    return { ok: true, kind, close, ports: f.domain.ports };
  }
  if (kind === "rpc-receipt" || kind === "rpc-consent") {
    let result = "accepted";
    try {
      await instance.runtime.secrets.set("app:fake", "FAKE");
    } catch {
      result = "refused";
    }
    let close = "released";
    try {
      await handle.close();
    } catch {
      close = "retained";
    }
    return {
      ok: true,
      kind,
      result,
      close,
      thenCalls,
      sets: f.counts.set,
      ports: f.domain.ports,
    };
  }
  if (kind === "crash-credential") {
    f.state.setGate = deferred();
    void instance.runtime.secrets
      .set("app:shared", "FAKE-UNRESOLVED")
      .catch(() => {});
    await f.entered.promise;
    process.send({ kind, waiting: true });
    return new Promise(() => {});
  }
  if (kind === "connection-fault") {
    const path = join(base, "workspace");
    await fs.mkdir(path);
    instance.runtime.tokens.set("fake", "d".repeat(64));
    const chmod = fs.chmod;
    fs.chmod = async (...a) => {
      if (a[0] === join(path, ".cingcing", "connection.json"))
        throw Object.assign(Error("FAKE-PATH-PRIVATE"), { code: "EIO" });
      return chmod(...a);
    };
    syncBuiltinESMExports();
    await assert.rejects(
      instance.runtime.writeConnection({ id: "fake", workspacePath: path }),
    );
    let close = "released";
    try {
      await handle.close();
    } catch {
      close = "retained";
    }
    assert.equal(close, "retained");
    return { kind, ok: true, close, ports: f.domain.ports };
  }
  const rename = fs.rename,
    failed = deferred();
  let armed = true;
  if (kind === "health")
    await instance.store.transact((s) => {
      s.worker.status = "FAKE-STALE";
    });
  fs.rename = async (...args) => {
    if (armed && args[1] === join(f.domain.actualRoot, "state.json")) {
      const row = JSON.parse(await fs.readFile(args[0], "utf8"));
      if (kind === "health" || row.worker.lifecycle === "stopped") {
        armed = false;
        failed.resolve();
        throw Object.assign(Error("FAKE-PATH-PRIVATE"), { code: "EIO" });
      }
    }
    return rename(...args);
  };
  syncBuiltinESMExports();
  if (kind === "health") {
    instance.runtime.onChange();
    await failed.promise;
  }
  let close = "released";
  try {
    await handle.close();
  } catch {
    close = "retained";
  }
  assert.equal(close, "retained");
  assert.equal(armed, false);
  const before = { ...f.counts };
  await assert.rejects(async () =>
    instance.store.transact((s) => {
      s.worker.status = "FAKE-LATE";
    }),
  );
  assert.deepEqual(f.counts, before);
  return { kind, ok: true, close, ports: f.domain.ports };
}
process.once("message", (m) =>
  run(m).then(
    (r) => process.send(r),
    () => process.send({ ok: false, code: "fixture_failed" }),
  ),
);
