import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixture, deferred } from "./plugin-atomic-fixture.mjs";
import { FeishuConnection } from "../../src/feishu.mjs";
async function run({ base, kind }) {
  const f = await fixture(null, { base });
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
