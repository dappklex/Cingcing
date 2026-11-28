// Test supervisor only. The installed worker loads a built ordinary dist (the
// real bundles: the real Lark SDK, the real assertHost) under the REAL installed
// Orca loader (plugin-host-entry.js in Orca Helper, ELECTRON_RUN_AS_NODE), in a
// lab HOME. The worker, and every child it spawns, runs under a seatbelt
// profile that denies every network but loopback: nothing here can reach
// Feishu, the model vendor or any other host. The supervisor answers
// secrets.get (token:* -> a fixed fake) and statusBar.update, refuses
// everything else, and records what was asked. Unlike the A line's client it
// never asks the running Orca host anything: the plugin's CLI is pointed at
// the caller's fixture through ORCA_CLI_COMMAND.
import { execFileSync, spawn } from "node:child_process";

export const loader = "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
export const executable = "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const sandbox = "/usr/bin/sandbox-exec";
// Loopback only, by the direction-specific filters (an outbound allowance
// written as `network* (local ip "localhost:*")` also matches a connect to
// any remote: measured here, an external connect went through — the
// `remote ip` form refuses it with EPERM, in the worker and in its children).
// The one exec let out of the sandbox is /bin/ps: the paired entry's
// assertHost runs it, a seatbelt-sandboxed process cannot exec the setuid
// binary (spawnSync /bin/ps EPERM), and a `process-exec*` allowance without
// the literal lets the worker's own connects out too. The worker itself
// stays sandboxed before and after that exec.
const profile =
  '(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:*")) (allow network-inbound (local ip "localhost:*")) (allow network-bind (local ip "localhost:*")) (allow process-exec (literal "/bin/ps") (with no-sandbox))';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One worker under the real loader. `outcome` tells whether the worker reached
// ready or died first (a fatal activation error, or an exit); a worker that is
// ready is stopped by the loader's shutdown.
export async function startLabWorker({ pluginRoot, home, dir, env = {}, readyTimeout = 60000 }) {
  const child = spawn(sandbox, ["-p", profile, executable, loader], {
    serialization: "json",
    cwd: home,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      HOME: home,
      TMPDIR: dir,
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      ...env,
    },
  });
  const output = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => output.push(String(chunk)));
  const exit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const requests = new Map();
  const asked = [];
  const events = [];
  let id = 0,
    finish;
  // Every TCP endpoint the worker and its descendants hold, sampled from
  // outside the sandbox while the worker runs (lsof under the seatbelt is
  // allowed, but this way the record is the supervisor's own).
  const peersSeen = new Set();
  const family = () => {
    const pids = [child.pid];
    for (let i = 0; i < pids.length; i++) {
      let out = "";
      try {
        out = execFileSync("/usr/bin/pgrep", ["-P", String(pids[i])], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        // pgrep exits 1 for a process without children.
      }
      for (const line of out.split("\n")) if (line.trim()) pids.push(Number(line.trim()));
    }
    return pids;
  };
  const sample = () => {
    try {
      const out = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-iTCP", "-Fpn", "-p", family().join(",")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const m of out.matchAll(/^n(.+)$/gm)) peersSeen.add(m[1].trim());
    } catch {
      // lsof exits 1 when nothing holds a TCP socket.
    }
  };
  const sampler = setInterval(sample, 300);
  sampler.unref();
  const ready = new Promise((resolve, reject) => {
    finish = { resolve, reject };
  });
  child.on("message", (m) => {
    if (m.kind === "req") {
      asked.push(m.method + (m.method === "secrets.get" ? " " + m.params?.key : ""));
      const ok = m.method === "secrets.get" || m.method === "statusBar.update";
      child.send({
        orca: 1,
        kind: "res",
        id: m.id,
        ...(ok
          ? {
              result:
                m.method === "secrets.get"
                  ? {
                      value: m.params?.key?.startsWith("token:") ? "7".repeat(64) : null,
                    }
                  : { ok: true },
            }
          : {
              error: { code: "not_permitted", message: "offline fixture refusal", retryable: false },
            }),
      });
    } else if (m.kind === "evt" && m.event === "ready") finish.resolve();
    else if (m.kind === "evt" && m.event === "fatal") {
      events.push("fatal: " + String(m.payload?.error ?? JSON.stringify(m.payload)));
      finish.reject(Object.assign(Error(String(m.payload?.error ?? "fatal")), { fatal: true }));
    } else if (m.kind === "res") requests.get(m.id)?.(m);
  });
  child.once("error", (error) => finish.reject(error));
  child.once("exit", (code, signal) => finish.reject(Object.assign(Error(`worker exited before ready (${code ?? signal})`), { exited: true })));
  child.send({
    orca: 1,
    kind: "evt",
    event: "init",
    payload: {
      pluginId: "local.cingcing",
      pluginRoot,
      mainEntry: "main.mjs",
      grantedCapabilities: [],
    },
  });
  const timer = setTimeout(() => {
    events.push("not ready within " + readyTimeout + "ms");
    child.kill("SIGTERM");
    finish.reject(Object.assign(Error("worker not ready within " + readyTimeout + "ms"), { timeout: true }));
  }, readyTimeout);
  let outcome;
  try {
    await ready;
    outcome = { ready: true };
  } catch (error) {
    outcome = { ready: false, error: error.message };
  }
  clearTimeout(timer);
  async function call(name, input = {}) {
    const n = ++id;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(n);
        reject(Error("request timed out: " + name));
      }, 15000);
      requests.set(n, (m) => {
        clearTimeout(timer);
        requests.delete(n);
        resolve(m);
      });
      child.send({
        orca: 1,
        kind: "req",
        id: n,
        method: "panel.request",
        params: {
          panel: { id: "fixture-panel", surface: "panel", contributionId: "cingcing" },
          name,
          input,
        },
      });
    });
  }
  return {
    pid: child.pid,
    outcome,
    events,
    asked,
    peers: () => [...peersSeen],
    output: () => output.join(""),
    call,
    // Polls the panel's snapshot until the worker's startup settles.
    async settled(maxMs = 60000) {
      let snapshot;
      for (let i = 0; i < Math.ceil(maxMs / 200); i++) {
        try {
          snapshot = await call("snapshot");
        } catch {
          break;
        }
        const s = snapshot.result?.worker?.startup;
        if (s === "complete" || s === "failed") break;
        await sleep(200);
      }
      return snapshot;
    },
    async stop() {
      clearInterval(sampler);
      if (outcome.ready) child.send({ orca: 1, kind: "evt", event: "shutdown", payload: {} });
      // A worker that reported a fatal error exits by itself: it is let to, so
      // the exit code is its own (the loader's, after a refused activation).
      else if ((await Promise.race([exit, sleep(3000).then(() => null)])) !== null) return exit;
      const result = await Promise.race([exit, sleep(15000).then(() => null)]);
      if (result === null) {
        child.kill("SIGKILL");
        return { ...(await exit), killed: true };
      }
      return result;
    },
  };
}
