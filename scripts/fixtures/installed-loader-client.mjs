// Test supervisor only. The installed worker loads the actual bundled default entry.
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { openSync } from "node:fs";
import { once } from "node:events";
export async function startInstalledLoader({
  pluginRoot,
  loader,
  executable,
  home,
  dir,
  // Optional argv prefix wrapped around the loader (e.g. a sandbox-exec
  // profile). Additive: absent, the loader is forked exactly as before.
  wrap,
  // Optional append-mode capture for the loader's stderr (the writer's
  // [Cingcing] diagnostic lines). Additive: absent, stderr stays discarded.
  stderrPath,
  // Optional extra environment used by release-evidence callers; PATH remains
  // the loader's explicit isolation default unless the caller overrides it.
  env: extraEnv = {},
}) {
  const env = {
    ...{
      ELECTRON_RUN_AS_NODE: "1",
      HOME: home,
      TMPDIR: dir,
      PATH: "/usr/bin:/bin",
    },
    ...extraEnv,
  };
  const stderr = stderrPath ? openSync(stderrPath, "a") : "ignore";
  const child = wrap
    ? spawn(wrap[0], [...wrap.slice(1), loader], {
        serialization: "json",
        cwd: home,
        stdio: ["ignore", "ignore", stderr, "ipc"],
        env,
      })
    : fork(loader, [], {
        execPath: executable,
        execArgv: [],
        // The installed 1.4.281 loader runs Electron's Node 24 (45.4.1/24.22.3,
        // unchanged from 1.4.280); a Node >=25 supervisor must speak JSON IPC or
        // every message silently fails to parse.
        serialization: "json",
        cwd: home,
        stdio: ["ignore", "ignore", stderr, "ipc"],
        env,
      });
  const exit = once(child, "exit");
  const requests = new Map();
  let id = 0,
    finish;
  const ready = new Promise((resolve, reject) => {
    finish = { resolve, reject };
  });
  child.on("message", (m) => {
    if (m.kind === "req") {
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
                      value: m.params?.key?.startsWith("token:")
                        ? "7".repeat(64)
                        : null,
                    }
                  : { ok: true },
            }
          : {
              error: {
                code: "not_permitted",
                message: "offline fixture refusal",
                retryable: false,
              },
            }),
      });
    } else if (m.kind === "evt" && m.event === "ready") finish.resolve();
    else if (m.kind === "evt" && m.event === "fatal")
      finish.reject(Error(m.payload.error));
    else if (m.kind === "res") requests.get(m.id)?.(m);
  });
  child.once("exit", () => finish.reject(Error("worker exited before ready")));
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
          panel: {
            id: "fixture-panel",
            surface: "panel",
            contributionId: "cingcing",
          },
          name,
          input,
        },
      });
    });
  }
  // The installed loader emits ready only after the plugin's full offline
  // boot; under post-suite machine load that has exceeded 12 s (the worker
  // record showed startup complete while the client already SIGTERMed), so
  // the ready window is the boot's, not a greeting's.
  const timer = setTimeout(() => child.kill("SIGTERM"), 30000);
  try {
    await ready;
  } catch (e) {
    child.kill("SIGTERM");
    await exit;
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return {
    pid: child.pid,
    call,
    async stop() {
      child.send({ orca: 1, kind: "evt", event: "shutdown", payload: {} });
      const kills = setTimeout(() => child.kill("SIGKILL"), 7000);
      try {
        assert.equal((await exit)[0], 0);
      } finally {
        clearTimeout(kills);
      }
    },
  };
}
