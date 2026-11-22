import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createFeishuWsAsyncHost } from "../src/feishu-ws-host.mjs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
const owned = new Set();
// Test-only bounded process capture. Exit, process close and BOTH pipe closes
// are independent observations; a timeout/kill acknowledgement is not disposal.
async function closedProcess(args, { cwd = process.cwd(), env = {} } = {}) {
  const record = { child: null };
  owned.add(record);
  const out = { stdout: [], stderr: [] },
    bytes = { stdout: 0, stderr: 0 },
    closed = { stdout: false, stderr: false };
  let exitObserved = false,
    processClosed = false,
    exitCode,
    signal,
    timedOut = false,
    overflow = false,
    ioError = false,
    resolveDone,
    rejectDone,
    timer,
    settlement,
    settled = false;
  const deadline = performance.now() + 15000;
  const done = new Promise((r, j) => {
    resolveDone = r;
    rejectDone = j;
  });
  void done.catch(() => {});
  const check = () => {
    if (exitObserved && processClosed && closed.stdout && closed.stderr) {
      if (performance.now() >= deadline) timedOut = true;
      clearTimeout(timer);
      clearTimeout(settlement);
      if (!settled) {
        settled = true;
        owned.delete(record);
        resolveDone();
      }
    }
  };
  const kill = () => {
    try {
      if (!exitObserved) record.child?.kill("SIGKILL");
    } catch {}
  };
  timer = setTimeout(() => {
    timedOut = true;
    kill();
    settlement = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectDone(Error("cleanup_unconfirmed"));
      }
    }, 1000);
  }, 15000);
  record.child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
  record.child.on("error", () => {
    ioError = true;
    kill();
  });
  record.child.on("exit", (code, sig) => {
    exitObserved = true;
    exitCode = code;
    signal = sig;
    check();
  });
  record.child.on("close", () => {
    processClosed = true;
    check();
  });
  for (const name of ["stdout", "stderr"]) {
    record.child[name].on("data", (b) => {
      bytes[name] += b.length;
      if (bytes[name] > 65536) {
        overflow = true;
        kill();
      } else out[name].push(b);
    });
    record.child[name].on("error", () => {
      ioError = true;
      kill();
    });
    record.child[name].on("close", () => {
      closed[name] = true;
      check();
    });
  }
  await done;
  const receipt = {
    exitObserved,
    processClosed,
    closedFds: closed,
    exitCode,
    signal,
    timedOut: timedOut || performance.now() >= deadline,
    overflow,
    ioError,
  };
  const { exitCode: actualExitCode, ...physical } = receipt;
  assert.deepEqual(
    physical,
    {
      exitObserved: true,
      processClosed: true,
      closedFds: { stdout: true, stderr: true },
      signal: null,
      timedOut: false,
      overflow: false,
      ioError: false,
    },
  );
  assert.equal(actualExitCode, 0, Buffer.concat(out.stderr).toString("utf8"));
  return {
    receipt,
    stdout: Buffer.concat(out.stdout).toString("utf8"),
    stderr: Buffer.concat(out.stderr).toString("utf8"),
  };
}
test(
  "isolated Feishu build produces an independent worker in owned private output",
  { timeout: 30000 },
  async (t) => {
    const out = await mkdtemp(join(tmpdir(), "cingcing-isolated-build-"));
    t.after(async () => {
      assert.equal(owned.size, 0, "unknown process prevents output cleanup");
      await rm(out, { recursive: true, force: true });
    });
    const build = await closedProcess(["scripts/build.mjs"], {
      env: { CINGCING_BUILD_DIR: out },
    });
    assert.equal(build.receipt.exitObserved, true);
    await assert.doesNotReject(
      readFile(join(out, "feishu-ws-worker.mjs")),
      "missing independent Feishu worker artifact",
    );
    const workerBytes = await readFile(join(out, "feishu-ws-worker.mjs"));
    const mainBytes = await readFile(join(out, "main.mjs"));
    assert.ok(
      mainBytes.toString("utf8").includes(
        'new URL("./feishu-ws-worker.mjs", import.meta.url)',
      ),
      "bundled host retains its artifact-relative Worker URL",
    );
    assert.equal((await readdir(out)).includes("node_modules"), false);
    const text = workerBytes.toString("utf8");
    for (const module of [
      "src/feishu-ws-worker.mjs",
      "src/feishu-ws-control.mjs",
      "src/feishu-inbound.mjs",
      "node_modules/@larksuiteoapi/node-sdk/",
    ])
      assert.ok(text.includes(module), module);
    for (const module of [
      "feishu-rest",
      "feishu-isolated",
      "runtime",
      "main",
      "core",
      "orca",
      "native",
      "codex-managed",
      "managed-conversation-executor",
    ])
      assert.equal(text.includes("// src/" + module + ".mjs"), false, module);
    const probe = await closedProcess(
      [
        "--input-type=module",
        "--eval",
        `
  import assert from 'node:assert/strict';
  import http from 'node:http';import https from 'node:https';import net from 'node:net';import tls from 'node:tls';import {syncBuiltinESMExports} from 'node:module';
  let networkCalls=0;const deny=()=>{networkCalls++;throw Error('unexpected network while importing package');};
  http.request=deny;https.request=deny;net.Socket.prototype.connect=deny;tls.connect=deny;syncBuiltinESMExports();
  assert.equal(typeof globalThis.__dirname,'undefined');
  const main=await import(${JSON.stringify(pathToFileURL(join(out, "main.mjs")).href)});
  assert.equal(typeof main.default,'function');
  assert.equal(typeof main.createAtomicPlugin,'function');
  assert.equal(typeof main.createIsolatedFeishuAdapter,'function');
  await import(${JSON.stringify(pathToFileURL(join(out, "context-worker.mjs")).href)});
  const ws=await import(${JSON.stringify(pathToFileURL(join(out, "feishu-ws-worker.mjs")).href)});
  assert.equal(typeof ws.runFeishuWsWorker,'function');
  assert.equal(networkCalls,0);
  console.log('offline-clean-imports');
 `,
      ],
      { cwd: out, env: {} },
    );
    assert.match(probe.stdout, /offline-clean-imports/);
    const smoke = await workerSmoke(
      t,
      pathToFileURL(join(out, "feishu-ws-worker.mjs")).href,
    );
    const sha = (b) => createHash("sha256").update(b).digest("hex");
    t.diagnostic(
      JSON.stringify({
        scope: "offline-packaging-only",
        mainSha256: sha(mainBytes),
        contextSha256: sha(await readFile(join(out, "context-worker.mjs"))),
        wsSha256: sha(workerBytes),
        build: build.receipt,
        imports: probe.receipt,
        smoke,
      }),
    );
  },
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
// Fixture producer owns its rejection before any callback can use the promise.
function ownedCompletion() {
  const d = deferred();
  const holder = Object.freeze(
    Object.defineProperty(Object.create(null), Symbol.species, {
      value: Promise,
    }),
  );
  Object.defineProperty(d.promise, "constructor", {
    value: holder,
    writable: false,
    configurable: false,
  });
  Promise.prototype.then.call(
    d.promise,
    () => {},
    () => {},
  );
  return d;
}
const ownedVoid = () => {
  const d = ownedCompletion();
  d.resolve();
  return d.promise;
};
async function within(p, label) {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label + " deadline")), 4000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function workerSmoke(t, bundleUrl) {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const arrived = deferred(),
    completion = ownedCompletion(),
    exit = deferred();
  const faults = [];
  const workerRef = { worker: null };
  let worker,
    startGuards = 0,
    ackGuards = 0;
  const host = createFeishuWsAsyncHost({
    runId: "fake-bundle-run",
    generation: 1,
    startTimeoutMs: 3000,
    disposalTimeoutMs: 2000,
    callbackTimeoutMs: 3000,
    enterParentCallback: (fn) => fn(),
    beforeStartPost() {
      startGuards++;
    },
    beforeAcknowledge() {
      ackGuards++;
    },
    onEvent(event) {
      arrived.resolve(event);
      return completion.promise;
    },
    onHealth() {
      return ownedVoid();
    },
    onFault(fault) {
      faults.push(fault.code);
      return ownedVoid();
    },
    workerFactory(_entry, options) {
      worker = new Worker(
        new URL("fixtures/feishu-ws-bundle-smoke.mjs", import.meta.url),
        { ...options, workerData: { bundleUrl, gate: gate.buffer } },
      );
      workerRef.worker = worker;
      owned.add(workerRef);
      worker.once("exit", (code) => exit.resolve(code));
      worker.on("message", (encoded) => {
        const f = JSON.parse(encoded);
        if (f.type === "canonical-event") Atomics.store(gate, 2, f.seq);
      });
      return worker;
    },
  });
  async function confirmDisposed() {
    const proof = await host.dispose();
    assert.equal(
      proof.exitObserved && proof.terminationConfirmed,
      true,
      "retain output when Worker disposal is unconfirmed",
    );
    await within(exit.promise, "actual Worker exit");
    assert.equal(worker.threadId, -1);
    owned.delete(workerRef);
    return proof;
  }
  t.after(async () => {
    completion.resolve();
    await confirmDisposed();
  });
  await host.start({
    appId: "fake-app",
    appSecret: "FAKE_BUNDLE_SECRET_ONLY_IPC",
    botId: "fake-bot",
  });
  const event = await within(arrived.promise, "canonical event");
  assert.equal(event.text, "OFFLINE_BUNDLE_ONLY");
  assert.equal(event.actorId, "fake-owner");
  assert.equal(host.getHealthSnapshot().sdkState, "connected");
  // Real refresh roundtrip is a drain barrier beyond the event post, not a sleep.
  await host.refreshHealth({ timeoutMs: 2000 });
  assert.equal(
    Atomics.load(gate, 1),
    0,
    "pending async event must not receive IPC credit",
  );
  completion.resolve();
  const wait = Atomics.waitAsync(gate, 1, 0, 3000);
  if (wait.async) await within(wait.value, "event ACK");
  assert.equal(Atomics.load(gate, 1), 1);
  assert.equal(Atomics.load(gate, 0), 1);
  assert.equal(Atomics.load(gate, 5), 1);
  assert.equal(Atomics.load(gate, 6), 0);
  assert.equal(startGuards, 1);
  assert.ok(ackGuards >= 3);
  assert.deepEqual(faults, []);
  const proof = await confirmDisposed();
  assert.equal(proof.state, "disposed");
  assert.equal(proof.grade, "isolated_worker_terminated");
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.terminationConfirmed, true);
  assert.equal(worker.threadId, -1);
  return {
    startGuards,
    ackGuards,
    eventAck: Atomics.load(gate, 1),
    networkCalls: Atomics.load(gate, 6),
    ...proof,
  };
}
