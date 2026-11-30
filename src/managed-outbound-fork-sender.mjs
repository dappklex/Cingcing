// Internal parent-realm sender. The original fork owns canonical writes.
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import {
  assertContextManagedOutboundSourceCurrent,
  bindContextManagedOutboundSender,
  claimContextManagedOutboundBridge,
} from "./context-process.mjs";
import {
  assertFeishuRestPredispatchRefusal,
  FeishuRestClient,
} from "./feishu-rest.mjs";
import { assertMainManagedOutboundSource } from "./main.mjs";
import { pilotShape } from "./managed-pilot-profile.mjs";
import {
  assertOwnerCompletionRetained,
  assertPluginOwnerDomainActive,
  retainOwnerForCompletion,
} from "./plugin-owner.mjs";

const states = new WeakMap();
const ownerSlots = new WeakMap();
const retained = new Set();
const NativePromise = Promise;
const nativeThen = NativePromise.prototype.then;
const apply = Reflect.apply;
const species = Object.freeze({ [Symbol.species]: NativePromise });
const sendText = FeishuRestClient.prototype.sendText;
const fail = (code) =>
  Object.assign(new Error("Managed fork sender unavailable"), { code });

function deferred() {
  let resolve, reject;
  const promise = new NativePromise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  Object.defineProperty(promise, "constructor", { value: species });
  apply(nativeThen, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}

function observe(value, yes, no) {
  if (!types.isPromise(value)) throw fail("source_unknown");
  apply(nativeThen, value, [yes, no]);
}

function field(value, key) {
  if (!value || types.isProxy(value) || typeof value !== "object") return;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function messageId(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    /[\x00-\x1f\x7f-\x9f]/u.test(value) ||
    Buffer.byteLength(value) > 512
  )
    throw fail("invalid_response");
  return value;
}

function status(code) {
  return ["TIMEOUT", "MISSING_RECEIPT", "INVALID_RESPONSE"].includes(code)
    ? code
    : "TRANSPORT_ERROR";
}

export function claimForkManagedOutboundSenderDrain(input) {
  if (!pilotShape(input, ["service", "source", "bridge", "sender"]))
    throw fail("source_unqualified");
  const state = states.get(input.sender);
  if (
    !state ||
    input.service !== state.service ||
    input.source !== state.source ||
    input.bridge !== state.originalBridge
  )
    throw fail("source_unqualified");
  return state.assertDrained;
}

export function createForkManagedOutboundSender(input) {
  const fields = ["owner", "domain", "service", "source"];
  const usesMain = pilotShape(input, [...fields, "mainSource"]);
  if (!usesMain && !pilotShape(input, [...fields, "assembly"]))
    throw fail("source_unqualified");
  const { owner, domain, service, source } = input;
  let main, fixture;
  if (usesMain) {
    const { mainSource } = input;
    let full;
    try {
      full = assertMainManagedOutboundSource({ mainSource, service, source });
    } catch {
      throw fail("source_unqualified");
    }
    // The producing module attests the exact object before its methods are
    // captured. Keep the separate eight-field target by receiver identity.
    const { target, prepare, assertCurrent, assertDispatchCurrent, bind } =
      mainSource;
    main = {
      source: mainSource,
      target,
      prepare,
      assertCurrent,
      assertDispatchCurrent,
      bind,
      full,
    };
  } else {
    const { assembly } = input;
    if (!pilotShape(assembly, ["prepare", "admit", "assertDispatchCurrent"]))
      throw fail("source_unqualified");
    const { prepare, admit, assertDispatchCurrent } = assembly;
    if (
      ![prepare, admit, assertDispatchCurrent].every(
        (fn) => typeof fn === "function" && !types.isProxy(fn),
      )
    )
      throw fail("source_unqualified");
    // Explicit standalone fixture assembly. A failed Main assertion never
    // enters this path or constructs a replacement REST client.
    fixture = { prepare, admit, assertDispatchCurrent };
  }

  const originalBridge = claimContextManagedOutboundBridge({ service, source });
  const slots = ownerSlots.get(owner) ?? new Set();
  if (typeof owner !== "object" || owner === null || slots.size >= 2)
    throw fail("source_unqualified");
  const completion = deferred();
  const mainRequest = main && new AsyncLocalStorage();
  let bridge,
    pin,
    job,
    closing,
    closed = false,
    drained = false,
    ready = false;
  let checking = false,
    reentered = false;
  const state = {
    service,
    source,
    originalBridge,
    assertDrained() {
      if (!drained) throw fail("sender_cleanup_unconfirmed");
    },
  };

  function current(j, dispatch = false) {
    if (checking) {
      reentered = true;
      throw fail("source_changed");
    }
    checking = true;
    reentered = false;
    try {
      if (closed || j?.reentered) throw fail("source_changed");
      assertPluginOwnerDomainActive({ owner, domain });
      assertContextManagedOutboundSourceCurrent({
        owner,
        domain,
        service,
        source,
        bridge,
      });
      if (main) apply(main.assertCurrent, main.source, [main.target]);
      if (closed || reentered || j?.reentered || j?.unknown)
        throw fail("source_changed");
      if (dispatch) {
        // Last, passive assertion before the captured original invocation.
        const result = main
          ? apply(main.assertDispatchCurrent, main.source, [main.target])
          : apply(fixture.assertDispatchCurrent, undefined, [j.target]);
        if (result !== undefined) {
          unsupportedCallback(j, result);
          throw fail("source_unknown");
        }
        if (closed || reentered || j.reentered || j.unknown)
          throw fail("source_changed");
      }
    } finally {
      checking = false;
    }
  }

  function finish() {
    if (
      !ready ||
      !closed ||
      drained ||
      (job &&
        (job.launching ||
          job.admissionPending ||
          job.nativePending ||
          job.publicPending ||
          job.rpcPending ||
          job.retry ||
          job.unknown ||
          job.durability ||
          job.write ||
          (job.intent && !job.persisted)))
    )
      return;
    drained = true;
    slots.delete(state);
    retained.delete(state);
    completion.resolve();
    closing?.resolve();
  }

  function outcome(j, result, code) {
    if (j.decided) return;
    j.decided = true;
    j.result.resolve(
      Object.freeze({
        status: result,
        ...(j.outboxId ? { outboxId: j.outboxId } : {}),
        ...(code ? { code } : {}),
      }),
    );
  }

  function refuseClose(code) {
    closing?.reject(fail(code));
    closing = null;
  }

  function unknown(j, original) {
    if (!j.unknown) j.unknown = { original };
    // The original source is unsupported. A known fork/RPC result cannot
    // establish its lifetime. Keep the pin even if a late public result arrives.
    outcome(j, "source_unknown", "source_unknown");
    refuseClose("source_unknown");
    try {
      owner.beginDrain();
    } catch {}
  }

  function unsupportedCallback(j, value) {
    unknown(j, value);
    // The first observation of a returned or thrown guard value is only for
    // rejection ownership. It cannot qualify that unsupported source.
    if (types.isPromise(value)) {
      try {
        observe(
          value,
          () => {},
          () => {},
        );
      } catch {}
    }
  }

  function durability(j) {
    j.durability = true;
    outcome(j, "durability_unknown", "durability_unknown");
    refuseClose("durability_unknown");
  }

  function report(j) {
    if (j.durability) outcome(j, "durability_unknown", "durability_unknown");
    else if (j.receipt && j.persisted === "sent") outcome(j, "sent");
    else if (j.disposition && j.persisted === "uncertain")
      outcome(j, j.knownNoDispatch ? "not_sent" : "uncertain", j.disposition);
  }

  function track(j, packet, done, rejected) {
    j.rpcPending++;
    observe(
      packet.completion,
      (raw) => {
        j.rpcPending--;
        try {
          done(raw);
        } catch {
          durability(j);
        }
        finish();
      },
      (error) => {
        j.rpcPending--;
        rejected(error);
        finish();
      },
    );
  }

  function publish(j) {
    if (
      !j.intent ||
      j.write ||
      (j.receipt ? j.persisted === "sent" || j.receiptConflict : !j.disposition || j.persisted)
    )
      return;
    const write = { kind: j.receipt ? "complete" : "uncertain", packet: null };
    j.write = write; // Reserve before a retention check can reenter.
    try {
      assertOwnerCompletionRetained(pin);
      const packet =
        write.kind === "complete"
          ? bridge.complete({ externalMessageId: j.receipt })
          : bridge.uncertain({ code: j.disposition });
      write.packet = packet;
      track(
        j,
        packet,
        (result) => {
          if (write.kind === "complete" && result.state === "uncertain" &&
              (result.code === "INVALID_RESPONSE" || result.operation?.state === "receipt_conflict")) {
            j.receiptConflict = true;
            j.write=null;
            j.persisted="uncertain";
            j.disposition="INVALID_RESPONSE";
            j.durability=false;
            report(j);
            return;
          }
          if (
            (write.kind === "complete" &&
              (result.state !== "sent" ||
                (result.externalMessageId ??
                  result.receipt?.externalMessageId) !== j.receipt)) ||
            (write.kind === "uncertain" && result.state !== "uncertain")
          ) {
            durability(j);
            return;
          }
          j.write = null;
          j.durability = false;
          j.persisted = result.state;
          report(j);
          publish(j);
        },
        () => durability(j),
      );
      observe(
        packet.decision,
        () => {},
        () => {
          if (j.write === write) durability(j);
        },
      );
    } catch {
      // No receipt is authorized through any other B/REST route. Retry can
      // retry metadata only, after an exact lookup if the original was posted.
      j.write = write.packet ? write : null;
      durability(j);
    }
  }

  function recordDisposition(j, code) {
    j.disposition ??= code;
    publish(j);
    report(j);
  }

  function sdkFulfilled(j, raw, handoff) {
    j.nativePending = false;
    try {
      const code = field(raw, "code");
      if (code !== undefined && code !== 0) throw fail("invalid_response");
      // REST's first intrinsic observer already checks and copies the raw
      // native fulfillment before exposing this protected response.
      const receipt = messageId(field(field(raw, "data"), "message_id"));
      j.receipt = receipt;
      publish(j);
      handoff.resolve({ code: 0, data: { message_id: receipt } });
    } catch {
      recordDisposition(j, "INVALID_RESPONSE");
      handoff.reject(fail("invalid_response"));
    }
    finish();
  }

  function ownRequest(j, invoke, assertPredispatchRefusal) {
    const handoff = deferred();
    if (
      j !== job ||
      j.requestSeen ||
      typeof invoke !== "function" ||
      types.isProxy(invoke) ||
      (main &&
        (typeof assertPredispatchRefusal !== "function" ||
          types.isProxy(assertPredispatchRefusal)))
    ) {
      unknown(j, invoke);
      handoff.reject(fail("source_unknown"));
      return handoff.promise;
    }
    j.requestSeen = true;
    j.invoke = invoke;
    j.assertPredispatchRefusal = assertPredispatchRefusal;
    j.admissionPending = true;
    let allowed = true,
      entered = false,
      original;
    const refuse = () => {
      j.knownNoDispatch = true;
      recordDisposition(j, "CONTEXT_CHANGED");
      handoff.reject(fail("source_changed"));
    };
    const beginNative = () => {
      if (!allowed || entered) throw fail("source_changed");
      entered = true;
      // Own the exact request before any final guard or SDK callback.
      j.nativePending = true;
      try {
        current(j, true);
      } catch (error) {
        if (!j.unknown && types.isPromise(error)) unsupportedCallback(j, error);
        j.nativePending = false;
        if (!j.unknown) refuse();
        else handoff.reject(fail("source_unknown"));
        return;
      }
      try {
        const raw = apply(invoke, undefined, []);
        j.native = raw;
        observe(
          raw,
          (value) => sdkFulfilled(j, value, handoff),
          (error) => {
            j.nativePending = false;
            recordDisposition(j, status(field(error, "code")));
            handoff.reject(fail("transport_error"));
            finish();
          },
        );
      } catch (error) {
        try {
          // Main handed off its exact wrapper, not the original REST thunk.
          // The wrapper's producer alone can prove that it refused entry.
          if (main) apply(assertPredispatchRefusal, undefined, []);
          else assertFeishuRestPredispatchRefusal({ invoke });
          j.nativePending = false;
          j.knownNoDispatch = true;
          recordDisposition(j, "TIMEOUT");
        } catch {
          unknown(j, j.native ?? error);
          recordDisposition(j, "OBSERVER_UNCONFIRMED");
        }
        handoff.reject(fail("source_unknown"));
      }
    };
    const admitted = (ok, raw) => {
      allowed = false;
      j.admissionPending = false;
      if (ok && raw !== undefined) {
        unsupportedCallback(j, raw);
        handoff.reject(fail("source_unknown"));
      }
      if (!entered && !j.unknown) refuse();
      finish();
    };
    try {
      original = main
        ? apply(main.prepare, main.source, [main.target])
        : apply(fixture.admit, undefined, [j.target, beginNative]);
      j.admission = original;
      observe(
        original,
        (raw) => {
          // This native observer was installed inside the original Main
          // ownRequest, preserving the producer's private request context.
          if (main && raw === undefined) beginNative();
          admitted(true, raw);
        },
        () => admitted(false),
      );
    } catch (error) {
      allowed = false;
      unknown(j, original ?? error);
      handoff.reject(fail("source_unknown"));
    }
    return handoff.promise;
  }

  function constructFixtureRest(j) {
    const readyRest = deferred();
    let allowed = true,
      invoked = false,
      client,
      original;
    const install = (args) => {
      if (
        !allowed ||
        invoked ||
        !pilotShape(args, ["appId", "appSecret", "sdk"]) ||
        args.appId !== j.target.appId ||
        typeof args.appSecret !== "string" ||
        !args.appSecret.trim() ||
        !args.appSecret.isWellFormed() ||
        args.appSecret.includes("\0") ||
        Buffer.byteLength(args.appSecret) > 8192 ||
        !args.sdk ||
        types.isProxy(args.sdk)
      )
        throw fail("source_unqualified");
      invoked = true;
      current(j);
      try {
        client = new FeishuRestClient({
          ...args,
          ownRequest: (invoke) => ownRequest(j, invoke),
        });
      } catch (error) {
        unknown(j, error);
        throw fail("source_unknown");
      }
    };
    try {
      original = apply(fixture.prepare, undefined, [j.target, install]);
      j.preparation = original;
      observe(
        original,
        (raw) => {
          allowed = false;
          if (raw !== undefined) unsupportedCallback(j, raw);
          if (!j.unknown && client) readyRest.resolve();
          else readyRest.reject(fail("source_unqualified"));
        },
        () => {
          allowed = false;
          readyRest.reject(fail("source_changed"));
        },
      );
    } catch (error) {
      allowed = false;
      unknown(j, original ?? error);
      readyRest.reject(fail("source_unknown"));
    }
    return { ready: readyRest.promise, client: () => client };
  }

  async function launch(j) {
    try {
      current();
      const prepared = bridge.prepare();
      track(
        j,
        prepared,
        () => {},
        () => {},
      );
      const original = await prepared.decision;
      if (original.state !== "prepared") {
        outcome(j, "not_sent", "not_prepared");
        return;
      }
      j.outboxId = original.outboxId;
      j.target = original.target;
      if (main) {
        const fields = Object.keys(main.full);
        if (
          fields.length !== Object.keys(j.target).length ||
          !fields.every(
            (key) =>
              Object.hasOwn(j.target, key) && j.target[key] === main.full[key],
          )
        ) {
          outcome(j, "not_sent", "target_conflict");
          return;
        }
      }
      current(j);
      let rest, bound, boundSend;
      if (main) {
        bound = apply(main.bind, main.source, [
          {
            ownRequest: (invoke, refusal) => ownRequest(j, invoke, refusal),
          },
        ]);
        boundSend = field(bound, "sendText");
      } else {
        rest = constructFixtureRest(j);
        await rest.ready;
      }
      current(j);
      const begin = bridge.begin();
      j.begin = begin;
      track(
        j,
        begin,
        (result) => {
          j.beginDone = true;
          j.durability = false;
          if (result.state === "sending") j.intent = true;
          publish(j);
        },
        () => durability(j),
      );
      let grant;
      try {
        grant = await begin.decision;
      } catch {
        j.knownNoDispatch = true;
        recordDisposition(j, "OBSERVER_UNCONFIRMED");
        if (!j.beginDone) durability(j);
        else outcome(j, "not_sent", "permission_unconfirmed");
        return;
      }
      if (grant.grant !== "send_once") {
        outcome(j, "not_sent", "permission_unconfirmed");
        return;
      }
      j.intent = true;
      try {
        current(j);
      } catch {
        j.knownNoDispatch = true;
        recordDisposition(j, "CONTEXT_CHANGED");
        return;
      }
      j.publicPending = true;
      try {
        const result = main
          ? mainRequest.run(j, () =>
              apply(boundSend, bound, [
                {
                  target: main.target,
                  uuid: j.outboxId,
                  text: original.text,
                },
              ]),
            )
          : apply(sendText, rest.client(), [
              {
                receiveId: j.target.externalChatId,
                receiveIdType: "chat_id",
                uuid: j.outboxId,
                text: original.text,
              },
            ]);
        j.publicOriginal = result;
        observe(
          result,
          (raw) => {
            j.publicPending = false;
            if (!j.receipt || field(raw, "messageId") !== j.receipt)
              unknown(j, raw);
            report(j);
            finish();
          },
          (error) => {
            j.publicPending = false;
            if (!j.requestSeen) unknown(j, result);
            recordDisposition(j, status(field(error, "code")));
            finish();
          },
        );
      } catch (error) {
        unknown(j, error);
        recordDisposition(j, "OBSERVER_UNCONFIRMED");
      }
    } catch {
      outcome(
        j,
        j.rpcPending ? "durability_unknown" : "not_sent",
        "source_changed",
      );
    } finally {
      j.launching = false;
      finish();
    }
  }

  const sender = Object.freeze({
    send(...args) {
      // A callback on the original Main request may run during async
      // preparation, before the final synchronous guard becomes current.
      if (job && mainRequest?.getStore() === job) {
        job.reentered = true;
        throw fail("source_changed");
      }
      if (checking) {
        reentered = true;
        throw fail("source_changed");
      }
      if (args.length) throw fail("invalid_arguments");
      if (!ready || closed) throw fail("sender_closed");
      if (job) return job.result.promise;
      job = { result: deferred(), launching: true, rpcPending: 0 };
      state.job = job;
      void launch(job);
      return job.result.promise;
    },
    retryPersistence(...args) {
      if (args.length) return NativePromise.reject(fail("invalid_arguments"));
      const j = job;
      if (!j || j.unknown || (!j.intent && !j.begin))
        return NativePromise.reject(fail("receipt_unavailable"));
      if (j.retry) return j.retry.promise;
      const retry = deferred();
      j.retry = retry;
      void (async () => {
        const original = j.write?.packet ?? (!j.beginDone && j.begin);
        if (original) {
          let rejected = false;
          try {
            await original.decision;
          } catch {
            rejected = true;
          }
          if (
            rejected &&
            (j.write?.packet === original ||
              (!j.beginDone && j.begin === original))
          ) {
            try {
              assertOwnerCompletionRetained(pin);
              const lookup = bridge.lookup({ operationNonce: original.nonce });
              track(
                j,
                lookup,
                () => {},
                () => {},
              );
              const report = await lookup.decision;
              if (!["completed","receipt_conflict"].includes(report.operation?.state)) durability(j);
            } catch {
              durability(j);
            }
          }
        } else if (j.receipt || j.disposition) {
          publish(j);
          if (j.write?.packet) {
            try {
              await j.write.packet.decision;
            } catch {
              durability(j);
            }
          }
        } else {
          retry.reject(fail("receipt_unavailable"));
          return;
        }
        retry.resolve(
          Object.freeze({
            status:
              j.durability || j.write || !j.beginDone
                ? "durability_unknown"
                : j.persisted === "sent"
                  ? "sent"
                  : j.knownNoDispatch
                    ? "not_sent"
                    : "uncertain",
          }),
        );
      })().then(
        () => {
          j.retry = null;
          finish();
        },
        () => {
          j.retry = null;
          durability(j);
          retry.reject(fail("durability_unknown"));
        },
      );
      return retry.promise;
    },
    close() {
      closed = true;
      if (job?.unknown || job?.durability)
        return NativePromise.reject(
          fail(job.unknown ? "source_unknown" : "durability_unknown"),
        );
      if (drained) return completion.promise;
      closing ??= deferred();
      const answer = closing.promise;
      finish();
      return answer;
    },
  });

  states.set(sender, state);
  state.assertDrained = Object.freeze(state.assertDrained);
  slots.add(state);
  ownerSlots.set(owner, slots);
  try {
    // Install the exact sender binding before qualification/installer callbacks.
    bridge = bindContextManagedOutboundSender({
      service,
      source,
      bridge: originalBridge,
      sender,
    });
    assertPluginOwnerDomainActive({ owner, domain });
    pin = retainOwnerForCompletion(owner, completion.promise);
    if (closed) throw fail("source_unqualified");
    retained.add(state);
    ready = true;
  } catch {
    closed = true;
    ready = true;
    finish();
    throw fail("source_unqualified");
  }
  return sender;
}
