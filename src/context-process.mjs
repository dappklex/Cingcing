import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import {
  validateControl,
  publicControlError,
  controlError,
} from "./context-protocol.mjs";

export async function startContextProcess({
  databasePath,
  nodeExecutable = process.execPath,
}) {
  if (!isAbsolute(databasePath) || !isAbsolute(nodeExecutable))
    throw new TypeError("Absolute service paths required");
  const child = fork(
    fileURLToPath(new URL("./context-worker.mjs", import.meta.url)),
    [],
    {
      execPath: nodeExecutable,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
    },
  );
  const pending = new Map();
  let stopped = false;
  function terminate() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timers = [];
      const done = () => {
        for (const timer of timers) clearTimeout(timer);
        resolve();
      };
      child.once("exit", done);
      timers.push(setTimeout(() => child.kill("SIGTERM"), 2000));
      timers.push(setTimeout(() => child.kill("SIGKILL"), 4000));
      timers.push(
        setTimeout(() => {
          child.removeListener("exit", done);
          reject(new Error("Context service termination unconfirmed"));
        }, 6000),
      );
    });
  }
  const fail = () => {
    stopped = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(
        new Error(
          "Context service unavailable; mutation outcome may be uncertain",
        ),
      );
    }
    pending.clear();
  };
  child.on("error", fail);
  child.on("exit", fail);
  child.on("disconnect", fail);
  child.on("message", (message) => {
    const item = pending.get(message?.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (
      !message ||
      Object.keys(message).some(
        (k) => !["id", "error", "result"].includes(k),
      ) ||
      Object.hasOwn(message, "error") === Object.hasOwn(message, "result")
    )
      item.reject(controlError());
    else if (Object.hasOwn(message, "error")) {
      const e = publicControlError(message.error);
      item.reject(controlError(e.code, e.outcome));
    } else item.resolve(message.result);
  });
  function control(action, args = {}) {
    try {
      if (action !== "init") validateControl(action, args);
    } catch (e) {
      return Promise.reject(e);
    }
    if (stopped || !child.connected)
      return Promise.reject(new Error("Context service unavailable"));
    if (pending.size >= 100)
      return Promise.reject(new Error("Context control queue full"));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            "Context control timeout; mutation outcome may be uncertain",
          ),
        );
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      child.send({ id, action, args }, (error) => {
        if (error) {
          const p = pending.get(id);
          if (p) {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error("Context control transport lost"));
          }
        }
      });
    });
  }
  let endpoint;
  try {
    ({ endpoint } = await control("init", { databasePath }));
  } catch (error) {
    await terminate();
    throw error;
  }
  let closing;
  return {
    pid: child.pid,
    endpoint,
    control,
    close() {
      return (closing ??= (async () => {
        try {
          if (!stopped) await control("close");
        } finally {
          await terminate();
        }
      })());
    },
  };
}
