import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
export async function peer(t, scenario, providedBase) {
  const base =
    providedBase ?? (await fs.mkdtemp(join(tmpdir(), "credential-peer-")));
  const p = fork(
    fileURLToPath(new URL("./credential-task4-peer.mjs", import.meta.url)),
    [],
    { env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "",
    settled = false;
  const messages = [],
    waiters = [];
  p.stderr.on("data", (b) => {
    stderr = (stderr + b.toString()).slice(-4096);
  });
  const rejectAll = () => {
    for (const w of waiters.splice(0))
      w.reject(Error("Synthetic peer stopped before evidence"));
  };
  const exited = new Promise((resolve) =>
    p.once("exit", (code, signal) => {
      settled = true;
      rejectAll();
      resolve({ code, signal });
    }),
  );
  p.once("error", rejectAll);
  p.on("message", (m) => {
    const w = waiters.shift();
    if (w) w.resolve(m);
    else messages.push(m);
  });
  const bounded = async (promise) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, no) => {
          timer = setTimeout(() => no(Error("Synthetic peer deadline")), 12000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const next = () =>
    bounded(
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((resolve, reject) => {
            if (settled) reject(Error("Synthetic peer exited"));
            else waiters.push({ resolve, reject });
          }),
    );
  async function stop() {
    if (!settled) p.kill("SIGKILL");
    await bounded(exited);
  }
  t.after(async () => {
    await stop();
    if (!providedBase) await fs.rm(base, { recursive: true, force: true });
  });
  p.send({ base, scenario });
  return {
    base,
    next,
    stop,
    send: (m) => {
      if (!settled && p.connected) p.send(m);
    },
    stderr: () => stderr,
  };
}
