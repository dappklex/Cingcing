import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { types } from "node:util";

const activeSend = new AsyncLocalStorage();
const activeAttempt = new AsyncLocalStorage();
const now = performance.now.bind(performance);
const then = Promise.prototype.then;
const errnoCodes = new Set([
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_CANCELED",
  "EACCES",
  "EPERM",
  "ENOSPC",
  "EIO",
  "EBUSY",
  "EROFS",
]);
const tokenEndpoint =
  "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const messageEndpoint = "https://open.feishu.cn/open-apis/im/v1/messages";

function ownData(value, key) {
  if (value && typeof value === "object" && !types.isProxy(value))
    return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function numericApiCode(target, body) {
  const code = ownData(body, "code");
  if (Number.isSafeInteger(code) && code >= 0) target.apiCode = code;
}

function receiptPresent(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function errorMetadata(target, error) {
  const errno = ownData(error, "code");
  if (errnoCodes.has(errno)) target.errno = errno;
  const response = ownData(error, "response");
  const status = ownData(response, "status");
  if (Number.isInteger(status) && status >= 100 && status <= 599)
    target.httpStatus = status;
  numericApiCode(target, ownData(response, "data"));
}

export function createFeishuEgressDiagnostic(queueId, isCurrent) {
  if (
    typeof queueId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(queueId)
  ) {
    // Legacy queue IDs can still bind authority without entering diagnostics.
    return isCurrent
      ? {
          run: (invoke) => activeSend.run({ queueId, isCurrent }, invoke),
          snapshot() {},
        }
      : undefined;
  }
  const started = now();
  const stages = new Map();
  const stage = (name, outcome) => ({
    stage: name,
    outcome,
    elapsedMs: Math.floor(now() - started),
  });
  const enter = (name) => {
    if (stages.has(name)) return;
    if (!stages.has("token_cache")) {
      // In the pinned self-built SDK, the message POST is reached after
      // either the cached token or a successful tenant token POST.
      stages.set(
        "token_cache",
        stage("token_cache", name === "token_http" ? "miss" : "hit"),
      );
    }
    stages.set(name, stage(name, "entered"));
    return (outcome, value) => {
      const item = stage(name, outcome);
      if (outcome === "rejected") errorMetadata(item, value);
      else {
        numericApiCode(item, value);
        if (name === "message_http")
          item.receiptPresent = receiptPresent(
            ownData(ownData(value, "data"), "message_id"),
          );
      }
      stages.set(name, item);
    };
  };
  return {
    run(invoke) {
      return activeSend.run({ queueId, enter, isCurrent }, invoke);
    },
    snapshot(receipt) {
      if (stages.size === 0) return;
      const observed = Array.from(stages.values());
      if (receipt) {
        const item = stage("receipt_commit", receipt.outcome);
        item.receiptPresent = receiptPresent(
          ownData(receipt.result, "messageId"),
        );
        if (receipt.outcome === "failed") errorMetadata(item, receipt.error);
        observed.push(item);
      }
      // Samples are replaced on completion, so a late HTTP result cannot
      // mutate a snapshot that was already published with the queue state.
      return { queueId, stages: observed };
    },
  };
}

export function startFeishuTextAttempt(queueId, connectionSignal, timeoutMs) {
  const controller = new AbortController();
  const signal = AbortSignal.any([connectionSignal, controller.signal]);
  const deadline = now() + timeoutMs;
  const trace = activeSend.getStore();
  const isCurrent = trace?.queueId === queueId ? trace?.isCurrent : undefined;
  let closed = false;
  const cancel = () => {
    closed = true;
    controller.abort();
  };
  const assertOpen = () => {
    if (closed || signal.aborted || now() >= deadline) {
      cancel();
      throw Object.assign(new Error("Feishu text attempt expired"), {
        code: "ERR_CANCELED",
      });
    }
  };
  const attempt = {
    queueId,
    signal,
    assertCurrent() {
      assertOpen();
      try {
        if (isCurrent && !isCurrent()) cancel();
      } catch (error) {
        cancel();
        throw error;
      }
      assertOpen();
    },
  };
  return {
    run: (invoke) => activeAttempt.run(attempt, invoke),
    cancel,
    finish() {
      closed = true;
    },
  };
}

export function observeFeishuEgressHttp(http) {
  if (typeof http?.post !== "function" || typeof http?.request !== "function")
    return;
  function invoke(method, args, observe) {
    if (!observe) return Reflect.apply(method, http, args);
    let original;
    try {
      original = Reflect.apply(method, http, args);
    } catch (error) {
      observe("rejected", error);
      throw error;
    }
    if (types.isPromise(original)) {
      try {
        Reflect.apply(then, original, [
          (value) => observe("returned", value),
          (error) => observe("rejected", error),
        ]);
      } catch {
        // Diagnostic observation cannot change the SDK's original result.
      }
    }
    return original;
  }
  return Object.assign(Object.create(http), {
    post(...args) {
      const trace = activeSend.getStore();
      const isToken = args[0] === tokenEndpoint;
      const attempt = isToken ? activeAttempt.getStore() : undefined;
      const method = http.post;
      if (attempt) args[2] = { ...args[2], signal: attempt.signal };
      attempt?.assertCurrent();
      const observe =
        trace && isToken ? trace.enter?.("token_http") : undefined;
      return invoke(method, args, observe);
    },
    request(...args) {
      const trace = activeSend.getStore();
      const config = args[0];
      const isMessage =
        ownData(config, "url") === messageEndpoint &&
        ownData(config, "method") === "POST";
      const attempt = isMessage ? activeAttempt.getStore() : undefined;
      const uuid = ownData(ownData(config, "data"), "uuid");
      if (attempt && uuid !== attempt.queueId)
        throw new Error("Feishu text attempt UUID changed");
      // A refused attempt must not appear as a message HTTP entry.
      const method = http.request;
      attempt?.assertCurrent();
      const observe =
        trace && isMessage && uuid === trace.queueId
          ? trace.enter?.("message_http")
          : undefined;
      return invoke(method, args, observe);
    },
  });
}
