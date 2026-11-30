// Trusted, source-selected composition only. No Main/Credentials/Runtime/SDK
// producer qualification, activation, retry, attach, or parent-drain proof.
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { FeishuRestClient, originalFeishuPickerSdkResult } from "./feishu-rest.mjs";
import {
  createFeishuWsAsyncHost,
  holdFeishuWsIngressForReadySlot,
} from "./feishu-ws-host.mjs";
const P = Promise,
  then = P.prototype.then,
  apply = Reflect.apply;
const outboundAdapters = new WeakMap(),
  adapterHosts = new WeakSet(),
  outboundSendText = FeishuRestClient.prototype.sendText;
const species = Object.freeze(
  Object.defineProperty(Object.create(null), Symbol.species, { value: P }),
);
const failure = (code = "TRANSPORT_ERROR") =>
  Object.assign(new Error(`Isolated Feishu unavailable (${code})`), { code });
const codeOf = (e) =>
  e && !types.isProxy(e)
    ? Object.getOwnPropertyDescriptor(e, "code")?.value
    : undefined;
const safe = (e) => {
  const code = codeOf(e);
  return failure(
    typeof code === "string" &&
      (/^API_[0-9]+$/.test(code) ||
        [
          "credential_unavailable",
          "credential_lease_unavailable",
          "AUTHORITY_CHANGED",
          "transport_attempt_unavailable",
          "INVALID_INPUT",
          "INVALID_RESPONSE",
          "TIMEOUT",
          "MISSING_RECEIPT",
          "CAPABILITY_UNAVAILABLE",
          "CONTEXT_CHANGED",
          "CONNECTION_UNCONFIRMED",
          "refresh_timeout",
          "refresh_busy",
          "refresh_capacity",
          "session_unavailable",
          "invalid_refresh",
        ].includes(code))
      ? code
      : "TRANSPORT_ERROR",
  );
};
function owned() {
  let resolve, reject;
  const promise = new P((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: species });
  void apply(then, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
function record(value, allowed, required = allowed) {
  if (
    !value ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw failure("INVALID_INPUT");
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (k) =>
        !allowed.includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), "value"),
    ) ||
    required.some((k) => !keys.includes(k))
  )
    throw failure("INVALID_INPUT");
  return value;
}
const id = (v) =>
  typeof v === "string" &&
  v.trim() &&
  v.isWellFormed() &&
  !v.includes("\0") &&
  Buffer.byteLength(v) <= 512;
const portKeys = [
  "prepareRest",
  "startWs",
  "request",
  "observe",
  "enterParentCallback",
  "assertCurrent",
  "beforeStartPost",
];
const callbackKeys = ["onMessage", "onHealth", "onError"];
function capture(value, keys, optional = []) {
  record(value, [...keys, ...optional], keys);
  const out = {};
  for (const key of [...keys, ...optional.filter((k) => Object.hasOwn(value, k))]) {
    const fn = value[key];
    if (typeof fn !== "function" || types.isProxy(fn))
      throw failure("CAPABILITY_UNAVAILABLE");
    out[key] = (...a) => apply(fn, value, a);
  }
  return Object.freeze(out);
}
function readPayload(method, input) {
  if (method === "get") {
    record(input, ["path", "params"], ["path"]);
    record(input.path, ["message_id"]);
    if (!id(input.path.message_id)) throw failure("INVALID_INPUT");
    if (input.params !== undefined) {
      record(input.params, ["user_id_type"]);
      if (input.params.user_id_type !== "open_id")
        throw failure("INVALID_INPUT");
    }
    return {
      path: { message_id: input.path.message_id },
      ...(input.params ? { params: { user_id_type: "open_id" } } : {}),
    };
  }
  record(input, ["params"]);
  const p = record(
    input.params,
    [
      "container_id_type",
      "container_id",
      "sort_type",
      "page_size",
      "start_time",
      "end_time",
      "page_token",
    ],
    ["container_id_type", "container_id", "sort_type", "page_size"],
  );
  if (
    p.container_id_type !== "chat" ||
    !id(p.container_id) ||
    p.sort_type !== "ByCreateTimeAsc" ||
    !Number.isInteger(p.page_size) ||
    p.page_size < 1 ||
    p.page_size > 50
  )
    throw failure("INVALID_INPUT");
  for (const key of ["start_time", "end_time"])
    if (
      p[key] !== undefined &&
      (typeof p[key] !== "string" ||
        !/^[-]?[0-9]{1,16}$/.test(p[key]) ||
        !Number.isSafeInteger(Number(p[key])))
    )
      throw failure("INVALID_INPUT");
  if (
    p.page_token !== undefined &&
    (typeof p.page_token !== "string" ||
      !p.page_token.trim() ||
      !p.page_token.isWellFormed() ||
      Buffer.byteLength(p.page_token) > 2048 ||
      /[\x00-\x1f\x7f]/.test(p.page_token))
  )
    throw failure("INVALID_INPUT");
  return {
    params: {
      container_id_type: "chat",
      container_id: p.container_id,
      sort_type: p.sort_type,
      page_size: p.page_size,
      ...(p.start_time === undefined ? {} : { start_time: p.start_time }),
      ...(p.end_time === undefined ? {} : { end_time: p.end_time }),
      ...(p.page_token === undefined ? {} : { page_token: p.page_token }),
    },
  };
}

// INTERNAL local dispatch evidence only. This exact one-use thunk refused its
// own guard before entering the normalizer. Guard work and other adapter unknown
// lifetimes are separate; this never grants I/O or adapter cleanup permission.
const observationAttempts = new WeakMap();
export function assertIsolatedFeishuObservationPredispatchRefusal(input) {
  const refuse = () => {
    throw failure("isolated_observation_predispatch_unproven");
  };
  if (
    !input ||
    types.isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1
  )
    return refuse();
  const d = Object.getOwnPropertyDescriptor(input, "invoke");
  if (!d || !Object.hasOwn(d, "value")) return refuse();
  const state = observationAttempts.get(d.value);
  if (!state || !state.attempted || !state.guardRefused || state.entered)
    return refuse();
}

// INTERNAL capture of this adapter's actual REST installation and original Main
// use. The receiver remains in the captured send closure.
export function claimIsolatedFeishuRestSource(input) {
  record(input, ["connection", "use", "request", "receiveId"]);
  const saved = outboundAdapters.get(input.connection);
  if (
    !saved ||
    saved.use !== input.use ||
    saved.request !== input.request ||
    !id(input.receiveId)
  )
    throw failure("CAPABILITY_UNAVAILABLE");
  return saved.capture(input.receiveId);
}

// INTERNAL settlement evidence for exactly the installed adapter and Main use.
export function claimIsolatedPickerSdkResult(input) {
  record(input, ["connection", "use", "observation", "operation"]);
  const saved = outboundAdapters.get(input.connection);
  if (!saved || saved.use !== input.use)
    throw failure("CAPABILITY_UNAVAILABLE");
  return saved.pickerResult(input.observation, input.operation);
}

// INTERNAL original Main composition only. An actual adapter connection and
// actual host must match, as must the original notification and request ports.
export function holdIsolatedFeishuIngress(connection, host, use, assertCurrent) {
  const saved = outboundAdapters.get(connection);
  if (!saved && !adapterHosts.has(host)) return;
  if (
    !saved || saved.host !== host ||
    saved.request !== use.request || saved.observe !== use.observe
  )
    throw failure("CAPABILITY_UNAVAILABLE");
  return holdFeishuWsIngressForReadySlot(host, assertCurrent);
}

export function createIsolatedFeishuAdapter(input, { observeTextEgress = false } = {}) {
  record(
    input,
    [
      "appId",
      "runId",
      "generation",
      "callbacks",
      "use",
      "sdk",
      "workerFactory",
      "holdIngressAck",
    ],
    ["appId", "runId", "generation", "callbacks", "use"],
  );
  const { appId, runId, generation, sdk, workerFactory } = input;
  if (
    !id(appId) ||
    !id(runId) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    (workerFactory !== undefined &&
      (typeof workerFactory !== "function" || types.isProxy(workerFactory)))
  )
    throw failure("INVALID_INPUT");
  const suppliedUse = input.use,
    use = capture(suppliedUse, portKeys),
    mainRequest = Object.getOwnPropertyDescriptor(suppliedUse, "request").value,
    callbacks = capture(input.callbacks, callbackKeys, ["onCard", "onComment"]);
  const reads = new AsyncLocalStorage(),
    managedRequests = new AsyncLocalStorage(),
    unknown = new Set(),
    sources = new Set();
  let rest,
    restInstallation,
    methods,
    readMethods,
    opening,
    closing,
    closed = false,
    failed = false,
    installed = false;
  const local = () => {
    if (closed || failed) throw failure("CONTEXT_CHANGED");
  };
  const outsideManagedRequest = (fn) =>
    managedRequests.getStore() ? managedRequests.exit(fn) : fn();
  function check(allowFault = false) {
    if (closed || (!allowFault && failed)) throw failure("CONTEXT_CHANGED");
    const value = use.assertCurrent();
    if (value !== undefined) {
      retainUnknown({ kind: "guard", original: value });
      throw failure("CONNECTION_UNCONFIRMED");
    }
    if (closed || (!allowFault && failed)) throw failure("CONTEXT_CHANGED");
  }
  function retainUnknown(source) {
    unknown.add(source);
    failed = true;
  }
  function observe(original, yes, no, kind) {
    const source = { kind, original };
    sources.add(source);
    if (!types.isPromise(original)) {
      sources.delete(source);
      retainUnknown(source);
      throw failure();
    }
    try {
      void apply(then, original, [
        (raw) => {
          sources.delete(source);
          yes(raw);
        },
        (error) => {
          sources.delete(source);
          no(error);
        },
      ]);
    } catch {
      sources.delete(source);
      retainUnknown(source);
      throw failure("CONNECTION_UNCONFIRMED");
    }
  }
  function invokeAsyncPort(invoke, kind) {
    try {
      return invoke();
    } catch (error) {
      // An async port may have admitted work before losing its handoff. Keep
      // the exact thrown source and fence; WS disposal cannot settle that work.
      // Passive synchronous guards do not pass through this boundary.
      retainUnknown({ kind: `${kind}-throw`, original: error });
      throw safe(error);
    }
  }
  function voidPort(invoke, done, kind) {
    const d = owned();
    try {
      const original = invokeAsyncPort(invoke, kind);
      observe(
        original,
        (raw) => {
          try {
            if (raw !== undefined) throw failure("INVALID_RESPONSE");
            done();
            d.resolve();
          } catch (e) {
            d.reject(safe(e));
          }
        },
        (e) => d.reject(safe(e)),
        kind,
      );
    } catch (e) {
      d.reject(safe(e));
    }
    return d.promise;
  }
  function request(invoke) {
    const managed = managedRequests.getStore();
    if (managed) {
      local();
      if (managed.installedOwnRequest !== request || managed.entered)
        throw failure("CONTEXT_CHANGED");
      managed.entered = true;
      return managedRequests.exit(() => use.request(invoke, managed.source));
    }
    check();
    const currentRead = reads.getStore();
    let original;
    try {
      original = use.request(() => {
        check();
        if (
          currentRead &&
          (!currentRead.active || currentRead.adapter !== reads)
        )
          throw failure("CONTEXT_CHANGED");
        return invoke();
      });
    } catch (error) {
      // A trusted port that throws has not supplied an observable job result.
      // Its producer still owns the original (including a thrown Promise).
      retainUnknown({ kind: "request-throw", original: error });
      throw safe(error);
    }
    // Return the SAME observable source to the reviewed REST observer, never
    // assimilate its raw result here. Producer owns it from creation separately.
    observe(
      original,
      () => {},
      () => {},
      "request",
    );
    return original;
  }
  function normalize(kind, fn, value) {
    // Own and harden the actual normalizer BEFORE Runtime/callback/result code.
    const d = owned();
    let original;
    try {
      original = fn(value);
    } catch (error) {
      retainUnknown({ kind: `callback-${kind}-throw`, original: error });
      d.reject(safe(error));
      return d.promise;
    }
    try {
      if (["health", "error"].includes(kind) && original === undefined) {
        d.resolve();
        return d.promise;
      }
      observe(
        original,
        (raw) => {
          try {
            if (kind === "message") {
              if (
                !raw ||
                types.isProxy(raw) ||
                Object.getPrototypeOf(raw) !== Object.prototype
              )
                throw failure("INVALID_RESPONSE");
              const status = Object.getOwnPropertyDescriptor(raw, "status");
              if (!status || !Object.hasOwn(status, "value"))
                throw failure("INVALID_RESPONSE");
              if (["received", "duplicate", "ignored"].includes(status.value))
                record(raw, ["status"]);
              else if (status.value === "unsupported") {
                record(raw, ["status", "messageId"]);
                if (!id(raw.messageId)) throw failure("INVALID_RESPONSE");
              } else throw failure("INVALID_RESPONSE");
            } else if (raw !== undefined) throw failure("INVALID_RESPONSE");
            d.resolve();
          } catch (e) {
            d.reject(safe(e));
          }
        },
        (e) => d.reject(safe(e)),
        `callback-${kind}`,
      );
    } catch (e) {
      d.reject(safe(e));
    }
    return d.promise;
  }
  function callback(kind, fn, value, allowFault = false) {
    const d = owned();
    const state = { attempted: false, guardRefused: false, entered: false };
    const invoke = () => {
      if (state.attempted) throw failure("CONTEXT_CHANGED");
      state.attempted = true;
      try {
        check(allowFault);
      } catch (error) {
        state.guardRefused = true;
        throw error;
      }
      // Record BEFORE any normalizer promise allocation or Runtime invocation.
      state.entered = true;
      return normalize(kind, fn, value);
    };
    observationAttempts.set(invoke, state);
    try {
      const original = invokeAsyncPort(() => use.observe(invoke), "observe");
      observe(
        original,
        (raw) => {
          if (raw === undefined) d.resolve();
          else d.reject(failure("INVALID_RESPONSE"));
        },
        (e) => d.reject(safe(e)),
        "observe",
      );
    } catch (e) {
      d.reject(safe(e));
    }
    return d.promise;
  }
  function connectionSnapshot() {
    const raw = hostSnapshot();
    return { ...raw, state: closed ? "closed" : failed ? "failed" : raw.state };
  }
  function healthSnapshot(raw = connectionSnapshot()) {
    const known =
      Number.isSafeInteger(raw.observedAt) &&
      ["idle", "connecting", "connected", "reconnecting", "failed"].includes(
        raw.sdkState,
      );
    return {
      ...raw,
      capability: known ? "available" : "unavailable",
      state: closed
        ? "closed"
        : failed || ["failed", "cleanup_unconfirmed"].includes(raw.state)
          ? "blocked"
          : ["disposing", "disposed", "closed"].includes(raw.state)
            ? "closed"
            : raw.sdkState === "failed"
              ? "blocked"
              : raw.sdkState === "idle" || !known
                ? "unknown"
                : raw.state,
    };
  }
  const wsHost = createFeishuWsAsyncHost({
    runId,
    generation,
    workerFactory,
    ...(input.holdIngressAck !== undefined && { holdIngressAck: input.holdIngressAck }),
    // Give SDK discovery (15 s) and the socket upgrade (10 s) time to
    // settle and deliver health before applying the parent deadline.
    startTimeoutMs: 30000,
    startupRetryLimitMs: 60000,
    enterParentCallback: use.enterParentCallback,
    beforeStartPost() {
      check();
      const value = use.beforeStartPost();
      if (value !== undefined) {
        retainUnknown({ kind: "start-guard", original: value });
        throw failure();
      }
      local();
    },
    beforeAcknowledge() {
      check();
    },
    onEvent: (event) => callback("message", callbacks.onMessage, event),
    ...(callbacks.onCard && {
      onCard: (event, deadline) =>
        callback("card", (value) => callbacks.onCard(value, deadline), event),
    }),
    ...(callbacks.onComment && {
      onComment: (event) => callback("comment", callbacks.onComment, event),
    }),
    onHealth: (snapshot) => {
      const h = healthSnapshot(snapshot);
      return callback("health", callbacks.onHealth, {
        status: h.state === "blocked" ? "error" : h.state,
        generation,
        lastEventAt: h.lastCanonicalEventAt,
      });
    },
    onFault: (f) => {
      const terminal = !["sdk_event_error", "event_invalid"].includes(f.code);
      if (terminal) failed = true;
      const ingress = [
        "sdk_event_error",
        "event_invalid",
        "callback_failed",
        "callback_timeout",
      ].includes(f.code);
      return callback(
        "error",
        callbacks.onError,
        Object.assign(new Error("Isolated Feishu event failed"), {
          code: ingress
            ? f.code === "sdk_event_error"
              ? "WS_TRANSPORT_ERROR"
              : "EVENT_ERROR"
            : "WS_CONNECTION_FAILED",
          stage: ingress ? "ingress" : "transport",
        }),
        terminal,
      );
    },
  });
  // Actual same-module factory methods are captured; no caller proof DTO/facade.
  const dispose = wsHost.dispose,
    proof = wsHost.getDisposalEvidence,
    hostSnapshot = wsHost.getHealthSnapshot,
    refresh = wsHost.refreshHealth;
  const context = proof();
  function same(p) {
    return (
      p &&
      p.runId === context.runId &&
      p.instanceId === context.instanceId &&
      p.generation === context.generation
    );
  }
  function close() {
    if (closing) return closing;
    closed = true;
    rest?.closeTextEgress();
    const d = owned();
    closing = d.promise;
    try {
      observe(
        dispose(),
        (returned) => {
          const current = proof();
          const unused = (p) =>
            same(p) &&
            p.state === "not_started" &&
            p.grade === "unconfirmed" &&
            p.exitObserved === false &&
            p.terminationConfirmed === false &&
            p.exitCode === null;
          const stopped = (p) =>
            same(p) &&
            p.state === "disposed" &&
            p.grade === "isolated_worker_terminated" &&
            p.exitObserved === true &&
            p.terminationConfirmed === true &&
            Number.isInteger(p.exitCode);
          if (
            ((unused(returned) && unused(current)) ||
              (stopped(returned) && stopped(current))) &&
            unknown.size === 0
          )
            d.resolve();
          else d.reject(failure("CONNECTION_UNCONFIRMED"));
        },
        () => d.reject(failure("CONNECTION_UNCONFIRMED")),
        "dispose",
      );
    } catch {
      d.reject(failure("CONNECTION_UNCONFIRMED"));
    }
    // No join of parent callback/REST sources here: Main owns their independent
    // drain. Unknown source invocation/installation is sticky and cannot mint cleanup.
    return closing;
  }
  function install(secret) {
    check();
    if (installed) throw failure("INVALID_INPUT");
    if (
      typeof secret !== "string" ||
      !secret.trim() ||
      !secret.isWellFormed() ||
      secret.includes("\0") ||
      Buffer.byteLength(secret) > 8192
    )
      throw failure("INVALID_INPUT");
    installed = true;
    const ownRequest = request;
    const candidate = new FeishuRestClient({
      appId,
      appSecret: secret,
      sdk,
      ownRequest,
      observeTextEgress,
    });
    const client = candidate.client;
    readMethods = {
      receiver: client.im?.message,
      get: client.im?.message?.get,
      list: client.im?.message?.list,
    };
    methods = {
      send: candidate.send,
      sendText: candidate.sendText,
      uploadImage: candidate.uploadImage,
      sendImage: candidate.sendImage,
      uploadFile: candidate.uploadFile,
      sendFile: candidate.sendFile,
      publishDocument: candidate.publishDocument,
      finishDocument: candidate.finishDocument,
      inspectDocument: candidate.inspectDocument,
      sendCard: candidate.sendCard,
      updateCard: candidate.updateCard,
      readComment: candidate.readComment,
      replyComment: candidate.replyComment,
    };
    check();
    rest = candidate;
    restInstallation = Object.freeze({
      receiver: candidate,
      sendText: outboundSendText,
      ownRequest,
    });
  }
  function connect() {
    if (opening) return opening;
    const d = owned();
    opening = d.promise;
    let phase = "CONNECTION_PREPARATION_FAILED";
    function reject(error) {
      failed = true;
      const fault = safe(error);
      const code = codeOf(error);
      let description = phase;
      if (code === "credential_lease_unavailable" || code === "credential_unavailable") {
        description = "CONNECTION_CREDENTIAL_UNAVAILABLE";
      } else if (code === "AUTHORITY_CHANGED" || code === "transport_attempt_unavailable" || code === "CONTEXT_CHANGED") {
        description = "CONNECTION_SOURCE_CHANGED";
      } else if (phase === "BOT_IDENTITY_FAILED") {
        if (code === "IDENTITY_NETWORK") description = "BOT_IDENTITY_NETWORK";
        else if (typeof code === "string" && /^API_[0-9]+$/.test(code)) description = "BOT_IDENTITY_API_REFUSED";
        else if (code === "TIMEOUT") description = "BOT_IDENTITY_TIMEOUT";
      } else if (phase === "WS_START_FAILED") {
        const snapshot = hostSnapshot();
        const cause = snapshot.faultCode;
        if (cause === "start_timeout") {
          if (snapshot.sdkState === "connected") description = "WS_READY_ACK_TIMEOUT";
          else if (Number.isSafeInteger(snapshot.nextConnectTime)) description = "WS_RETRY_START_TIMEOUT";
          else description = "WS_START_TIMEOUT";
        } else if (cause === "sdk_failed" || cause === "sdk_start_failed") description = "WS_SDK_START_FAILED";
        else if (cause) description = "WS_HOST_START_FAILED";
      }
      fault.connectionFault = description;
      d.reject(fault);
    }
    try {
      check();
      observe(
        voidPort(
          () => use.prepareRest(install),
          () => {
            check();
            if (!rest) throw failure("CAPABILITY_UNAVAILABLE");
          },
          "prepare",
        ),
        () => {
          try {
            check();
            phase = "BOT_IDENTITY_FAILED";
            observe(
              rest.getBotIdentity({ retryNetworkFailure: true }),
              (identity) => {
                try {
                  check();
                  if (!identity || !id(identity.botId))
                    throw failure("INVALID_RESPONSE");
                  phase = "WS_START_FAILED";
                  observe(
                    voidPort(
                      () => use.startWs(identity.botId),
                      () => {
                        check();
                        const h = hostSnapshot();
                        if (
                          !same(h) ||
                          !Number.isSafeInteger(h.observedAt) ||
                          !["connected", "reconnecting"].includes(h.state)
                        )
                          throw failure("CONNECTION_UNCONFIRMED");
                      },
                      "start",
                    ),
                    () => d.resolve(),
                    reject,
                    "start-result",
                  );
                } catch (e) {
                  reject(e);
                }
              },
              reject,
              "identity",
            );
          } catch (e) {
            reject(e);
          }
        },
        reject,
        "prepare-result",
      );
    } catch (e) {
      reject(e);
    }
    return opening;
  }
  function business(name, args) {
    try {
      check();
      if (!rest || reads.getStore()) throw failure("CAPABILITY_UNAVAILABLE");
      return outsideManagedRequest(() => apply(methods[name], rest, [args]));
    } catch (e) {
      const d = owned();
      d.reject(safe(e));
      return d.promise;
    }
  }
  function read(method, input) {
    const d = owned();
    try {
      const r = reads.getStore();
      if (
        !r ||
        r.adapter !== reads ||
        !r.active ||
        !r.executing ||
        r.used ||
        (method === "get") !== (r.stage === "inbox-message")
      )
        throw failure("CONTEXT_CHANGED");
      const payload = readPayload(method, input),
        fn = readMethods?.[method],
        receiver = readMethods?.receiver;
      if (typeof fn !== "function" || types.isProxy(fn))
        throw failure("CAPABILITY_UNAVAILABLE");
      // The original diagnostic closure's binding check runs inside admission.
      // Only callback-free local/record checks remain before captured SDK apply.
      local();
      if (!r.active || !r.executing) throw failure("CONTEXT_CHANGED");
      r.used = true;
      const original = apply(fn, receiver, [payload]);
      r.original = original;
      // Return original to reviewed REST observation, without raw assimilation.
      return original;
    } catch (e) {
      d.reject(safe(e));
      return d.promise;
    }
  }
  function call(stage, fn) {
    const d = owned(),
      r = {
        adapter: reads,
        active: true,
        executing: false,
        used: false,
        matched: false,
        stage,
      };
    try {
      check();
      if (
        !rest ||
        !["inbox-message", "inbox-list", "outbound-list"].includes(stage) ||
        typeof fn !== "function" ||
        types.isProxy(fn)
      )
        throw failure("INVALID_INPUT");
      const invoke = () =>
        reads.run(r, () => {
          local();
          if (!r.active) throw failure("CONTEXT_CHANGED");
          r.executing = true;
          try {
            const result = fn();
            r.matched = r.used && result === r.original;
            return result;
          } finally {
            r.executing = false;
          }
        });
      const original = outsideManagedRequest(() => rest.call(stage, invoke));
      observe(
        original,
        (raw) => {
          r.active = false;
          if (r.matched) d.resolve(raw);
          else d.reject(failure("INVALID_RESPONSE"));
        },
        (e) => {
          r.active = false;
          d.reject(safe(e));
        },
        "read",
      );
    } catch (e) {
      r.active = false;
      d.reject(safe(e));
    }
    return d.promise;
  }
  function refreshHealth(input = {}) {
    const d = owned();
    try {
      check();
      record(input, ["timeoutMs"], []);
      observe(
        refresh(input),
        (raw) => {
          try {
            check();
            if (
              !same(raw) ||
              raw.freshness !== "refreshed" ||
              !id(raw.requestId)
            )
              throw failure("INVALID_RESPONSE");
            d.resolve(healthSnapshot(raw));
          } catch (e) {
            d.reject(safe(e));
          }
        },
        (e) => d.reject(safe(e)),
        "refresh",
      );
    } catch (e) {
      d.reject(safe(e));
    }
    return d.promise;
  }
  const message = Object.freeze({
    get: (input) => read("get", input),
    list: (input) => read("list", input),
  });
  const connection = Object.freeze({
    options: Object.freeze({ appId }),
    connect,
    close,
    call,
    client: Object.freeze({ im: Object.freeze({ message }) }),
    getConnectionSnapshot: connectionSnapshot,
    getHealthSnapshot: () => healthSnapshot(),
    refreshHealth,
    send: (args) => business("send", args),
    sendText: (args) => business("sendText", args),
    uploadImage: (args) => business("uploadImage", args),
    sendImage: (args) => business("sendImage", args),
    uploadFile: (args) => business("uploadFile", args),
    sendFile: (args) => business("sendFile", args),
    publishDocument: (args) => business("publishDocument", args),
    finishDocument: (args) => business("finishDocument", args),
    inspectDocument: (args) => business("inspectDocument", args),
    sendCard: (args) => business("sendCard", args),
    updateCard: (args) => business("updateCard", args),
    readComment: (args) => business("readComment", args),
    replyComment: (args) => business("replyComment", args),
  });
  outboundAdapters.set(connection, {
    host: wsHost,
    use: suppliedUse,
    request: mainRequest,
    observe: Object.getOwnPropertyDescriptor(suppliedUse, "observe").value,
    pickerResult(observation, operation) {
      return originalFeishuPickerSdkResult(observation, restInstallation?.receiver, operation);
    },
    capture(receiveId) {
      local();
      const installation = restInstallation;
      if (!installation) throw failure("CAPABILITY_UNAVAILABLE");
      const { receiver, sendText, ownRequest: installedOwnRequest } =
          installation,
        source = Object.freeze(Object.create(null));
      const assertLocallyCurrent = () => {
        local();
        if (restInstallation !== installation || rest !== receiver)
          throw failure("CONTEXT_CHANGED");
      };
      return Object.freeze({
        source,
        assertLocallyCurrent,
        sendText(text, uuid) {
          assertLocallyCurrent();
          if (reads.getStore()) throw failure("CAPABILITY_UNAVAILABLE");
          const payload = { receiveId, receiveIdType: "chat_id", text, uuid };
          return managedRequests.run(
            { installedOwnRequest, source, entered: false },
            () => apply(sendText, receiver, [payload]),
          );
        },
      });
    },
  });
  adapterHosts.add(wsHost);
  return Object.freeze({ connection, wsHost });
}
