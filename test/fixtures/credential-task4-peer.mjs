// Own synthetic process only: deliberately retained owners exit with this process.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fixture, deferred } from "./credential-boundary.mjs";
import { createCredentialCompletionScope } from "../../src/credential-completion.mjs";
import { createTransportCredentials } from "../../src/transport-credentials.mjs";
import { createCredentialJournal } from "../../src/credential-journal.mjs";
import { acquirePluginOwner } from "../../src/plugin-owner.mjs";
const ownError = () => {
  const e = Error("FAKE-SECRET must never escape");
  Object.defineProperty(e, "code", {
    get() {
      throw Error("FAKE-SECRET code getter");
    },
  });
  return e;
};
async function refused(fn) {
  let failed = false;
  try {
    await fn();
  } catch (e) {
    failed = true;
    assert.equal(String(e.stack).includes("FAKE-SECRET"), false);
  }
  assert.equal(failed, true);
}
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function retained(f) {
  // Do not confuse the owner's in-process retained Set with physical TCP
  // retention: an independent process must observe every exact port occupied.
  const contender = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import net from 'node:net';
    for(const port of JSON.parse(process.argv[1])){
      await new Promise((yes,no)=>{
        const server=net.createServer();
        server.once('error',e=>e.code==='EADDRINUSE'?yes():no(Error('unexpected bind failure')));
        server.once('listening',()=>server.close(()=>no(Error('reservation was released'))));
        server.listen({host:'127.0.0.1',port,exclusive:true});
      });
    }
  `,
      JSON.stringify(f.domain.ports),
    ],
    { env: {}, encoding: "utf8", timeout: 6000, maxBuffer: 4096 },
  );
  assert.equal(
    contender.error,
    undefined,
    "independent contender must actually exit",
  );
  assert.equal(contender.signal, null);
  assert.equal(
    contender.status,
    0,
    "exact real TCP reservations must remain held",
  );
  await assert.rejects(
    acquirePluginOwner({
      domain: f.domain,
      qualification: f.qualification,
      shutdown: hooks(),
    }),
    { code: "owner_busy" },
  );
}
async function allRefuse(f, lease, counters, residue = false) {
  const before = { ...counters };
  for (const key of ["app:p", "token:p", "onboarding-app:p"]) {
    await refused(() => f.credentials.get(key));
    await refused(() => f.credentials.set(key, "FAKE-SECRET"));
  }
  await refused(() =>
    f.credentials.capture({
      projectId: "p",
      authorityProof: f.authority.capture("p"),
    }),
  );
  if (lease) {
    await refused(() => f.credentials.verify(lease));
    await refused(() => f.credentials.assertCurrent(lease));
    await refused(() =>
      f.credentials.withValue(lease, () => {
        counters.handoff++;
      }),
    );
  }
  if (residue) {
    const other = createTransportCredentials({
      owner: f.owner,
      journal: f.journal,
      authority: f.authority,
      hostSecrets: f.hostSecrets,
      completionScope: f.scope,
    });
    await refused(() => other.get("app:p"));
    await refused(() => other.set("token:p", "FAKE-SECRET"));
  } else {
    await refused(() =>
      createTransportCredentials({
        owner: f.owner,
        journal: f.journal,
        authority: f.authority,
        hostSecrets: f.hostSecrets,
        completionScope: f.scope,
      }),
    );
    await refused(() =>
      createCredentialCompletionScope({
        owner: f.owner,
        domain: f.domain,
        hostSecrets: f.hostSecrets,
      }),
    );
  }
  assert.deepEqual(counters, before);
}
async function run({ base, scenario }) {
  const counts = { get: 0, set: 0, handoff: 0 };
  let thenCalls = 0;
  const gate = deferred(),
    entered = deferred();
  const host = {
    get() {
      counts.get++;
      return Promise.resolve("FAKE-A");
    },
    set(key, value) {
      counts.set++;
      if (scenario === "crash-wait")
        process.send({ hostRequest: true, key, value });
      entered.resolve();
      if (scenario === "mutable-receipt") {
        const receipt = { accepted: true },
          result = Promise.resolve(receipt);
        receipt.then = (resolve) => {
          thenCalls++;
          resolve();
        };
        return result;
      }
      if (scenario === "rejected") return Promise.reject(ownError());
      if (scenario === "sync-throw") throw ownError();
      if (scenario === "dispatch-only")
        return Promise.resolve({ accepted: true });
      if (scenario === "thenable")
        return {
          then(a) {
            a();
          },
        };
      if (scenario === "rejected-hidden-then") {
        const p = Promise.reject(ownError());
        Object.defineProperty(p, "then", {
          get() {
            throw ownError();
          },
        });
        return p;
      }
      return gate.promise;
    },
  };
  const listeners = [];
  if (scenario === "lost") {
    const create = net.createServer;
    net.createServer = (...a) => {
      const server = create(...a);
      listeners.push(server);
      return server;
    };
  }
  const f = await fixture(null, {
    base,
    hostSecrets: host,
    skipScopeDrain: ["unknown", "normal-close"].includes(scenario),
    state: scenario === "successor" ? "successor-state" : "state",
  });
  const lease =
    scenario === "successor"
      ? null
      : await f.credentials.capture({
          projectId: "p",
          authorityProof: f.authority.capture("p"),
        });
  const path = join(f.domain.namespaceRoot, "credential-intents.json");
  if (scenario === "read-close") {
    const open = fs.open;
    let held,
      closes = 0;
    fs.open = async (...a) => {
      const h = await open(...a);
      if (a[0] === path) {
        held = h;
        h.close = async () => {
          closes++;
          throw ownError();
        };
      }
      return h;
    };
    await refused(() => f.credentials.get("app:p"));
    assert.equal((await held.stat()).isFile(), true);
    await allRefuse(f, lease, counts);
    await refused(() => f.journal.drain());
    await refused(() => f.owner.close());
    await retained(f);
    assert.equal(closes, 1);
    assert.equal((await held.stat()).isFile(), true);
    return { scenario, ok: true, counts, fdStillOpen: true };
  }
  if (scenario === "crash-wait") {
    void f.credentials.set("app:p", "FAKE-SECRET").catch(() => {});
    await entered.promise;
    process.send({ waiting: true });
    process.on("message", (m) => {
      if (m.fulfill) gate.resolve();
    });
    return new Promise(() => {});
  }
  if (scenario === "successor") {
    // Same immutable namespace, different actual root, no new bootstrap can erase
    // predecessor's protocol-produced writing intent.
    await allRefuse(f, lease, counts, true);
    return { scenario, ok: true, counts };
  }
  const ackSyncEntered = deferred(),
    ackSyncGate = deferred();
  let enableFault = false;
  let directorySyncs = 0,
    closeRequested = false;
  if (scenario === "ack-sync-fault" || scenario === "normal-close") {
    const open = fs.open;
    fs.open = async (...a) => {
      const h = await open(...a);
      if (a[0] === f.domain.namespaceRoot) {
        const sync = h.sync.bind(h);
        h.sync = async () => {
          directorySyncs++;
          if (scenario === "ack-sync-fault" && enableFault) throw ownError();
          if (scenario === "normal-close" && enableFault) {
            ackSyncEntered.resolve();
            await ackSyncGate.promise;
          }
          await sync();
        };
      }
      return h;
    };
  }
  const task = f.credentials.set("app:p", "FAKE-SECRET");
  void task.catch(() => {});
  await entered.promise;
  enableFault = true;
  if (scenario === "mutable-receipt") {
    let outcome = "accepted";
    try {
      await task;
    } catch (e) {
      outcome = e.code;
    }
    const phase = JSON.parse(await fs.readFile(path, "utf8")).keys["app:p"]
      .phase;
    let close = "released";
    try {
      await f.owner.close();
    } catch {
      close = "retained";
    }
    if (outcome !== "accepted") {
      await allRefuse(f, lease, counts);
      await retained(f);
    }
    return { ok: true, outcome, phase, close, thenCalls, counts };
  }
  if (scenario === "unknown") {
    const closed = f.owner.close();
    void closed.catch(() => {});
    await allRefuse(f, lease, counts);
    await retained(f);
    assert.equal(
      JSON.parse(await fs.readFile(path, "utf8")).keys["app:p"].phase,
      "writing",
    );
    return { scenario, ok: true, counts };
  }
  if (scenario === "sealed") f.journal.seal();
  if (scenario === "completion-callback-seal")
    f.setQualificationHook(() => f.journal.seal());
  if (scenario === "lost") {
    await Promise.all(
      listeners.map(
        (server) =>
          new Promise((resolve, reject) =>
            server.close((e) => (e ? reject(e) : resolve())),
          ),
      ),
    );
    assert.equal(
      listeners.every((server) => !server.listening),
      true,
    );
  }
  if (scenario === "normal-close") {
    const close = f.owner.close().then(() => {
      closeRequested = true;
      assert.ok(directorySyncs > 0);
    });
    await allRefuse(f, lease, counts);
    gate.resolve();
    await ackSyncEntered.promise;
    assert.equal(closeRequested, false);
    await retained(f);
    ackSyncGate.resolve();
    await task;
    await close;
    assert.equal(closeRequested, true);
    assert.equal(
      JSON.parse(await fs.readFile(path, "utf8")).keys["app:p"].phase,
      "acknowledged",
    );
    const successor = await acquirePluginOwner({
      domain: f.domain,
      qualification: f.qualification,
      shutdown: hooks(),
    });
    await successor.close();
    return { scenario, ok: true, counts, directorySyncs };
  }
  gate.resolve();
  await refused(() => task);
  await allRefuse(f, lease, counts);
  await refused(() => f.scope.drain());
  await refused(() => f.owner.close());
  if (scenario !== "lost") await retained(f);
  const phase = JSON.parse(await fs.readFile(path, "utf8")).keys["app:p"].phase;
  assert.equal(
    phase,
    scenario === "ack-sync-fault" ? "acknowledged" : "writing",
  );
  if (scenario === "ack-sync-fault") {
    // Visible ack is not a successful durable publication; even a new Journal and
    // failed repair cannot bypass the current process's namespace latch.
    await refused(() =>
      createCredentialJournal({ owner: f.owner, domain: f.domain }).read(),
    );
    await refused(() => f.journal.unreconciled({}));
  }
  return { scenario, ok: true, counts, phase };
}
process.once("message", (m) => {
  run(m).then(
    (result) => process.send(result),
    () => process.send({ ok: false, code: "fixture_assertion_failed" }),
  );
});
