import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import {
  validateControl,
  publicControlError,
  controlError,
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
} from "./context-protocol.mjs";

const authorityServices = new WeakMap();
const capturedThen = Promise.prototype.then;
// Only a service actually constructed here can supply this private fixed port.
// It exposes no raw postMessage, executable/factory override or public action.
export function claimContextAuthorityService(service) {
  const port = authorityServices.get(service);
  if (!port) throw controlError();
  return port;
}
// After attempting send, absent trustworthy receipt is never retry permission.
const transportError = (message, outcome = "outcome_unknown") =>
  Object.assign(new Error(message), {
    code: "context_control_failed",
    outcome,
  });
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
  const pending = new Map(),
    authorityPending = new Map();
  const post = child.send.bind(child);
  let bootId,
    childClosed = false,
    closeAcknowledged = false,
    finishPhysical;
  const physical = new Promise((resolve) => {
    finishPhysical = resolve;
  });
  Object.defineProperty(physical, "constructor", {
    value: Object.freeze({ [Symbol.species]: Promise }),
  });
  Reflect.apply(capturedThen, physical, [() => {}, () => {}]);
  const physicalCheck = () => {
    if (childClosed && closeAcknowledged) finishPhysical();
  };
  child.once("close", () => {
    childClosed = true;
    physicalCheck();
  });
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
          reject(transportError("Context service termination unconfirmed"));
        }, 6000),
      );
    });
  }
  const fail = () => {
    stopped = true;
    for (const p of authorityPending.values()) {
      clearTimeout(p.timer);
      p.decide(false);
    }
    // Unknown originals remain retained separately from the bounded decision.
    // Only actual acknowledged close + ChildProcess close releases physical.

    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(
        transportError(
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
    if (message?.channel === AUTHORITY_CHANNEL) {
      const p = authorityPending.get(message.nonce);
      if (!p) return;
      if (
        Object.getPrototypeOf(message) !== Object.prototype ||
        Object.keys(message).length !== 7 ||
        message.bootId !== bootId ||
        message.attachmentId !== p.frame.attachmentId ||
        message.action !== p.frame.action ||
        message.digest !== p.digest ||
        message.ok !== true
      )
        return;
      clearTimeout(p.timer);
      authorityPending.delete(message.nonce);
      p.decide(performance.now() < p.deadline);
      return;
    }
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
      item.reject(controlError("context_control_failed", "outcome_unknown"));
    else if (Object.hasOwn(message, "error")) {
      const e = publicControlError(message.error);
      const receipt = message.error;
      if (
        !receipt ||
        typeof receipt !== "object" ||
        Array.isArray(receipt) ||
        Object.keys(receipt).some((k) => !["code", "outcome"].includes(k)) ||
        receipt.code !== e.code ||
        !["not_submitted", "outcome_unknown"].includes(receipt.outcome)
      )
        item.reject(controlError("context_control_failed", "outcome_unknown"));
      else item.reject(controlError(e.code, e.outcome));
    } else item.resolve(message.result);
  });
  function control(action, args = {}) {
    try {
      if (action !== "init") validateControl(action, args);
    } catch (e) {
      return Promise.reject(e);
    }
    if (stopped || !child.connected)
      return Promise.reject(
        transportError("Context service unavailable", "not_submitted"),
      );
    if (pending.size >= 100)
      return Promise.reject(
        transportError("Context control queue full", "not_submitted"),
      );
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          transportError(
            "Context control timeout; mutation outcome may be uncertain",
          ),
        );
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      const sendFailed = () => {
        const p = pending.get(id);
        if (p) {
          clearTimeout(timer);
          pending.delete(id);
          p.reject(transportError("Context control transport lost"));
        }
      };
      try {
        post({ id, action, args }, (error) => {
          if (error) sendFailed();
        });
      } catch {
        sendFailed();
      }
    });
  }
  let endpoint;
  try {
    ({ endpoint, bootId } = await control("init", { databasePath }));
  } catch (error) {
    await terminate();
    throw error;
  }
  let closing;
  const service = {
    pid: child.pid,
    endpoint,
    control,
    close() {
      return (closing ??= (async () => {
        try {
          if (!stopped) {
            const receipt = await control("close");
            closeAcknowledged =
              receipt === true ||
              (receipt &&
                Object.getPrototypeOf(receipt) === Object.prototype &&
                Object.keys(receipt).length === 1 &&
                receipt.state === "stopped");
            physicalCheck();
          }
        } finally {
          await terminate();
        }
      })());
    },
  };
  function request(frame, digest, guard, startedAt = performance.now()) {
    validateAuthorityFrame(frame);
    if (
      frame.bootId !== bootId ||
      stopped ||
      closing ||
      !child.connected ||
      authorityPending.size >= 128
    )
      return Promise.resolve(false);
    if (!Number.isFinite(startedAt) || startedAt > performance.now())
      return Promise.resolve(false);
    const deadline = startedAt + 5000;
    return new Promise((resolve) => {
      let decided = false;
      const decide = (value) => {
        if (!decided) {
          decided = true;
          resolve(value);
        }
      };
      const timer = setTimeout(
        () => decide(false),
        Math.max(0, deadline - performance.now()),
      );
      authorityPending.set(frame.nonce, {
        frame,
        digest,
        decide,
        timer,
        deadline,
      });
      try {
        // Guard reentry cannot change the captured canonical frame or post.
        // No property read/callback/await between the liveness recheck and post.
        if (guard() !== undefined) throw controlError();
        if (
          stopped ||
          closing ||
          !child.connected ||
          performance.now() >= deadline
        )
          throw controlError();
        post(frame, (error) => {
          if (error) {
            clearTimeout(timer);
            decide(false);
          }
        });
      } catch {
        clearTimeout(timer);
        decide(false);
      }
    });
  }
  authorityServices.set(
    service,
    Object.freeze({
      bootId,
      physical,
      request,
      isCurrent: () =>
        !stopped && !closing && child.connected && typeof bootId === "string",
      stop: () =>
        service.close().then(() => {
          if (!closeAcknowledged)
            throw transportError("Context cleanup unconfirmed");
        }),
    }),
  );
  return service;
}
