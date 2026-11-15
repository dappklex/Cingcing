// Unmounted trusted composition only. Function ports below do not establish
// production source/lease/approval eligibility. No model/JSON/ready flag route.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { ManagedOutboundStore } from "./managed-outbound-store.mjs";
import { assertFeishuRestPredispatchRefusal } from "./feishu-rest.mjs";
import {
  assertPluginOwnerDomainActive,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "./plugin-owner.mjs";
const P = Promise,
  then = P.prototype.then,
  apply = Reflect.apply;
const species = Object.freeze(
  Object.defineProperty(Object.create(null), Symbol.species, { value: P }),
);
const groups = new WeakMap(),
  retained = new Set(),
  errors = new WeakSet();
const storeMethods = Object.fromEntries(
  ["readStatus", "beginAttempt", "recordReceipt", "markUncertain"].map((k) => [
    k,
    ManagedOutboundStore.prototype[k],
  ]),
);
function error(code) {
  const e = Object.assign(new Error("Managed sender unavailable"), { code });
  errors.add(e);
  return e;
}
function owned() {
  let resolve, reject;
  const promise = new P((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: species });
  apply(then, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
function shape(v, keys) {
  return (
    v &&
    !types.isProxy(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return d && Object.hasOwn(d, "value");
    })
  );
}
function capture(v, keys) {
  if (!shape(v, keys)) throw error("source_unqualified");
  return Object.fromEntries(
    keys.map((k) => {
      const f = Object.getOwnPropertyDescriptor(v, k).value;
      if (typeof f !== "function" || types.isProxy(f))
        throw error("source_unqualified");
      return [k, f];
    }),
  );
}
function id(v) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    !v.isWellFormed() ||
    /[\x00-\x1f\x7f-\x9f]/u.test(v) ||
    Buffer.byteLength(v) > 512
  )
    throw error("invalid_arguments");
  return v;
}
function field(v, key) {
  if (!v || types.isProxy(v) || Object.getPrototypeOf(v) !== Object.prototype)
    throw error("invalid_response");
  const d = Object.getOwnPropertyDescriptor(v, key);
  if (!d || !Object.hasOwn(d, "value")) throw error("invalid_response");
  return d.value;
}
function noThen(v) {
  if (v && typeof v === "object") {
    if (types.isProxy(v)) throw error("invalid_response");
    const d = Object.getOwnPropertyDescriptor(v, "then");
    if (d && (!Object.hasOwn(d, "value") || typeof d.value === "function"))
      throw error("invalid_response");
  }
}
function sdkMessage(raw) {
  noThen(raw);
  const code = Object.getOwnPropertyDescriptor(raw ?? {}, "code");
  if (
    code &&
    (!Object.hasOwn(code, "value") ||
      (code.value !== undefined && code.value !== 0))
  )
    throw error("invalid_response");
  const data = field(raw, "data");
  noThen(data);
  return id(field(data, "message_id"));
}
function publicMessage(raw) {
  noThen(raw);
  if (!shape(raw, ["messageId"])) throw error("invalid_response");
  return id(field(raw, "messageId"));
}
function publicError(e) {
  if (
    e &&
    !types.isProxy(e) &&
    (typeof e === "object" || typeof e === "function")
  ) {
    const code = Object.getOwnPropertyDescriptor(e, "code")?.value;
    if (code === "TIMEOUT") return "TIMEOUT";
    if (code === "MISSING_RECEIPT") return "MISSING_RECEIPT";
    if (code === "INVALID_RESPONSE") return "INVALID_RESPONSE";
  }
  return "TRANSPORT_ERROR";
}

export function createManagedOutboundSender(input) {
  if (!shape(input, ["owner", "domain", "outbound", "source"]))
    throw error("source_unqualified");
  const { owner, domain, outbound, source } = input;
  try {
    assertPluginOwnerDomainActive({ owner, domain });
  } catch {
    throw error("source_unqualified");
  }
  const ports = capture(source, [
    "createRest",
    "prepare",
    "assertCurrent",
    "assertDispatchCurrent",
  ]);
  const beginDrain = Object.getOwnPropertyDescriptor(
    owner,
    "beginDrain",
  )?.value;
  if (typeof beginDrain !== "function") throw error("source_unqualified");
  const completion = owned(),
    active = new AsyncLocalStorage(),
    jobs = new Map(),
    unknown = new Set();
  let group = groups.get(owner);
  if (!group) {
    group = { jobs: new Set() };
    groups.set(owner, group);
  }
  let closed = false,
    closing,
    checking = false,
    reentered = false,
    receiver,
    sendText,
    pin,
    factoryOriginal;
  const scope = { owner, domain, completion, jobs, unknown, ports };
  retained.add(scope);
  try {
    pin = retainOwnerForCompletion(owner, completion.promise);
  } catch {
    retained.delete(scope);
    throw error("source_unqualified");
  }
  function callStore(method, args) {
    return apply(storeMethods[method], outbound, [args]);
  }
  function drainOwner() {
    try {
      apply(beginDrain, owner, []);
    } catch {}
  }
  function sourceUnknown(j, original) {
    unknown.add(j ?? scope);
    if (j) {
      if (!j.unknown) j.unknownOriginal = original;
      j.unknown = true;
    } else scope.unknownOriginal ??= original;
    drainOwner();
    if (j) settle(j, "source_unknown", "source_unknown");
    if (closing) closing.reject(error("source_unknown"));
  }
  function absorbUnsupported(original) {
    // One intrinsic attempt only; a poisoned/unobservable original must have
    // producer rejection ownership. No then/catch retry or caller mutation.
    if (types.isPromise(original))
      try {
        apply(then, original, [() => {}, () => {}]);
      } catch {}
  }
  function local() {
    if (closed || unknown.size || reentered) throw error("source_changed");
  }
  function current(j) {
    if (checking) {
      reentered = true;
      throw error("source_reentry");
    }
    checking = true;
    reentered = false;
    try {
      local();
      assertPluginOwnerDomainActive({ owner, domain });
      const a = apply(ports.assertCurrent, undefined, [j.target]);
      if (a !== undefined) {
        sourceUnknown(j, a);
        absorbUnsupported(a);
        throw error("source_unknown");
      }
      assertPluginOwnerDomainActive({ owner, domain });
      local();
      const b = apply(ports.assertDispatchCurrent, undefined, [j.target]);
      if (b !== undefined) {
        sourceUnknown(j, b);
        absorbUnsupported(b);
        throw error("source_unknown");
      }
      // Last port is a trusted passive assertion: no callback/getter/await after
      // it, only private local state checks before the captured invocation.
      local();
    } catch (e) {
      if (types.isPromise(e)) {
        sourceUnknown(j, e);
        absorbUnsupported(e);
      }
      throw error("source_changed");
    } finally {
      checking = false;
    }
  }
  function settle(j, status, code) {
    if (j.outcomeDone) return;
    j.outcomeDone = true;
    j.outcome.resolve(
      Object.freeze({
        status,
        outboxId: j.outboxId,
        attemptId: j.attemptId,
        ...(code ? { code } : {}),
      }),
    );
  }
  function exactReceipt(s, r) {
    return (
      s.state === "sent" &&
      s.attemptId === r.attemptId &&
      s.targetDigest === r.targetDigest &&
      s.receipt?.attemptId === r.attemptId &&
      s.receipt?.targetDigest === r.targetDigest &&
      s.receipt?.externalMessageId === r.externalMessageId &&
      s.receipt?.receiptId === r.receiptId
    );
  }
  function persist(j) {
    if (j.persisting) return false;
    j.persisting = true;
    try {
      assertOwnerCompletionRetained(pin);
      if (j.receipt) {
        try {
          callStore("recordReceipt", j.receipt);
          j.persisted = true;
        } catch {
          const s = callStore("readStatus", { outboxId: j.outboxId });
          if (!exactReceipt(s, j.receipt)) throw error("durability_unknown");
          j.persisted = true;
        }
      } else if (j.disposition) {
        callStore("markUncertain", {
          attemptId: j.attemptId,
          code: j.disposition,
        });
        j.dispositionDone = true;
      }
      j.durability = false;
      return true;
    } catch {
      j.durability = true;
      settle(j, "durability_unknown", "durability_unknown");
      drainOwner();
      return false;
    } finally {
      j.persisting = false;
    }
  }
  function disposition(j, code) {
    if (j.receipt) return persist(j);
    if (!j.hasIntent) {
      j.dispositionDone = true;
      return true;
    }
    j.disposition ??= code;
    return persist(j);
  }
  function finish(j) {
    if (
      j.preparePending ||
      j.requestPending ||
      j.publicPending ||
      j.unknown ||
      j.durability
    )
      return;
    if (j.receipt && !j.persisted) return;
    if (j.hasIntent && !j.receipt && !j.dispositionDone) return;
    jobs.delete(j.outboxId);
    group.jobs.delete(j);
    j.done.resolve();
    if (closed && !jobs.size && !unknown.size) {
      completion.resolve();
      retained.delete(scope);
      closing?.resolve();
    }
  }
  function onSdk(j, raw, handoff) {
    j.requestPending = false;
    try {
      const messageId = sdkMessage(raw);
      j.receipt = Object.freeze({
        attemptId: j.attemptId,
        targetDigest: j.targetDigest,
        externalMessageId: messageId,
        receiptId: j.receiptId,
      });
      if (Buffer.byteLength(JSON.stringify(j.receipt)) > 8192)
        throw error("invalid_response");
      persist(j);
      // Never pass the original raw fulfillment to a resolver; the first observer
      // validates it, then gives REST a fresh receipt-only plain response.
      handoff.resolve({ code: 0, data: { message_id: messageId } });
    } catch {
      disposition(j, "INVALID_RESPONSE");
      handoff.reject(error("invalid_response"));
    }
    finish(j);
  }
  function ownRequest(invoke) {
    const handoff = owned(),
      j = active.getStore();
    if (
      !j ||
      !jobs.has(j.outboxId) ||
      j.requestSeen ||
      typeof invoke !== "function" ||
      types.isProxy(invoke)
    ) {
      if (j) sourceUnknown(j, invoke);
      else sourceUnknown(null, invoke);
      handoff.reject(error("source_unknown"));
      return handoff.promise;
    }
    j.requestSeen = true;
    j.invoke = invoke;
    j.preparePending = true;
    j.originals.push(invoke);
    let preparation;
    try {
      preparation = apply(ports.prepare, undefined, [j.target]);
      j.originals.push(preparation);
      if (!types.isPromise(preparation)) throw error("unsupported_prepare");
      apply(then, preparation, [
        (raw) => {
          j.preparePending = false;
          if (raw !== undefined) {
            sourceUnknown(j, raw);
            handoff.reject(error("source_unknown"));
            finish(j);
            return;
          }
          try {
            current(j);
          } catch {
            j.knownNoDispatch = true; // This exact job will never enter invoke.
            disposition(j, "CONTEXT_CHANGED");
            handoff.reject(error("source_changed"));
            finish(j);
            return;
          }
          // Register the exact request record BEFORE invoke. Final passive guard is
          // last: no async dispatch, property lookup or second SDK invocation follows.
          j.requestPending = true;
          try {
            const original = apply(invoke, undefined, []);
            j.originals.push(original);
            if (!types.isPromise(original)) throw error("unsupported_request");
            j.sdkDispatched = true;
            apply(then, original, [
              (raw) => onSdk(j, raw, handoff),
              () => {
                j.requestPending = false;
                disposition(j, "TRANSPORT_ERROR");
                handoff.reject(error("transport_error"));
                finish(j);
              },
            ]);
          } catch (e) {
            try {
              assertFeishuRestPredispatchRefusal({ invoke });
              j.knownNoDispatch = true; // Exact closure's positive non-entry proof.
              j.requestPending = false;
              disposition(j, "TIMEOUT");
              handoff.reject(error("not_dispatched"));
            } catch {
              sourceUnknown(j, e);
              disposition(j, "OBSERVER_UNCONFIRMED");
              handoff.reject(error("source_unknown"));
            }
            finish(j);
          }
        },
        () => {
          j.preparePending = false;
          j.knownNoDispatch = true; // Rejected preparation cannot enter invoke.
          disposition(j, "CONTEXT_CHANGED");
          handoff.reject(error("source_changed"));
          finish(j);
        },
      ]);
    } catch (e) {
      sourceUnknown(j, preparation ?? e);
      handoff.reject(error("source_unknown"));
    }
    return handoff.promise;
  }
  const sender = Object.freeze({
    send(args) {
      const outcome = owned();
      try {
        if (!shape(args, ["outboxId"])) throw error("invalid_arguments");
        id(args.outboxId);
        if (checking) {
          reentered = true;
          throw error("source_reentry");
        }
        local();
        if (jobs.has(args.outboxId))
          return jobs.get(args.outboxId).outcome.promise;
        const row = callStore("readStatus", args);
        if (row.state !== "pending" || row.blockedCode) {
          outcome.resolve({
            status: row.state === "sent" ? "sent" : "not_sent",
            outboxId: args.outboxId,
            attemptId: row.attemptId,
            code: "not_pending",
          });
          return outcome.promise;
        }
        if (group.jobs.size >= 2) throw error("capacity_exhausted");
        const target = Object.freeze({ ...row.target }),
          j = {
            outboxId: args.outboxId,
            target,
            targetDigest: row.targetDigest,
            attemptId: randomUUID(),
            receiptId: randomUUID(),
            outcome,
            done: owned(),
            originals: [],
            publicPending: false,
            preparePending: false,
            requestPending: false,
          };
        if (!row.target || !row.targetDigest) throw error("source_unqualified");
        jobs.set(j.outboxId, j);
        group.jobs.add(j);
        try {
          current(j);
        } catch {
          j.dispositionDone = true;
          settle(j, "not_sent", "source_changed");
          finish(j);
          return outcome.promise;
        }
        try {
          const permit = callStore("beginAttempt", {
            outboxId: j.outboxId,
            approvalId: target.approvalId,
            approvalRevision: target.approvalRevision,
            targetDigest: j.targetDigest,
            attemptId: j.attemptId,
          });
          if (permit.shouldSend !== true || permit.attemptId !== j.attemptId) {
            j.dispositionDone = true;
            settle(j, "not_sent", "permission_unconfirmed");
            finish(j);
            return outcome.promise;
          }
          j.hasIntent = true;
        } catch {
          j.knownNoDispatch = true; // Lost admission reply never enters sendText.
          try {
            const s = callStore("readStatus", { outboxId: j.outboxId });
            if (s.attemptId === j.attemptId) {
              j.hasIntent = true;
              disposition(j, "OBSERVER_UNCONFIRMED");
            } else j.dispositionDone = true;
          } catch {
            j.durability = true;
            drainOwner();
          }
          settle(
            j,
            j.durability ? "durability_unknown" : "not_sent",
            "permission_unconfirmed",
          );
          finish(j);
          return outcome.promise;
        }
        j.publicPending = true;
        try {
          const original = active.run(j, () =>
            apply(sendText, receiver, [
              {
                receiveId: target.externalChatId,
                receiveIdType: "chat_id",
                uuid: j.outboxId,
                text: row.result.text,
              },
            ]),
          );
          j.originals.push(original);
          if (!types.isPromise(original)) throw error("unsupported_public");
          apply(then, original, [
            (raw) => {
              j.publicPending = false;
              try {
                if (
                  !j.requestSeen ||
                  !j.receipt ||
                  publicMessage(raw) !== j.receipt.externalMessageId
                )
                  throw error("invalid_response");
                settle(
                  j,
                  j.durability
                    ? "durability_unknown"
                    : j.unknown
                      ? "source_unknown"
                      : "sent",
                );
              } catch {
                sourceUnknown(j, raw);
                if (!j.receipt) disposition(j, "INVALID_RESPONSE");
              }
              finish(j);
            },
            (e) => {
              j.publicPending = false;
              if (!j.requestSeen) sourceUnknown(j, original);
              disposition(j, publicError(e));
              settle(
                j,
                j.durability
                  ? "durability_unknown"
                  : j.unknown
                    ? "source_unknown"
                    : !j.sdkDispatched && j.disposition === "CONTEXT_CHANGED"
                      ? "not_sent"
                      : "uncertain",
                publicError(e),
              );
              finish(j);
            },
          ]);
        } catch (e) {
          sourceUnknown(j, e);
          disposition(j, "OBSERVER_UNCONFIRMED");
        }
        return outcome.promise;
      } catch (e) {
        outcome.reject(
          closed
            ? error("sender_closed")
            : errors.has(e)
              ? e
              : error("source_unqualified"),
        );
        return outcome.promise;
      }
    },
    retryPersistence(args) {
      const answer = owned();
      try {
        if (!shape(args, ["outboxId"])) throw error("invalid_arguments");
        id(args.outboxId);
        const j = jobs.get(args.outboxId);
        if (!j || (!j.receipt && !j.disposition))
          throw error("receipt_unavailable");
        const ok = persist(j);
        finish(j);
        answer.resolve({
          status: !ok
            ? "durability_unknown"
            : j.unknown
              ? "source_unknown"
              : j.receipt
                ? "sent"
                : j.knownNoDispatch
                  ? "not_sent"
                  : "uncertain",
          outboxId: j.outboxId,
          attemptId: j.attemptId,
        });
      } catch (e) {
        answer.reject(errors.has(e) ? e : error("receipt_unavailable"));
      }
      return answer.promise;
    },
    fence() {
      closed = true;
    },
    close() {
      closed = true;
      if (closing) return closing.promise;
      closing = owned();
      if (unknown.size) {
        closing.reject(error("source_unknown"));
        return closing.promise;
      }
      if (!jobs.size) {
        completion.resolve();
        retained.delete(scope);
        closing.resolve();
      }
      return closing.promise;
    },
  });
  try {
    const made = apply(ports.createRest, undefined, [
      Object.freeze({ ownRequest }),
    ]);
    factoryOriginal = made;
    if (
      !shape(made, ["receiver", "sendText"]) ||
      !made.receiver ||
      types.isProxy(made.receiver) ||
      typeof made.sendText !== "function" ||
      types.isProxy(made.sendText)
    )
      throw error("source_unqualified");
    receiver = made.receiver;
    sendText = made.sendText;
    assertPluginOwnerDomainActive({ owner, domain });
    local();
  } catch (e) {
    scope.factoryOriginal = factoryOriginal ?? e;
    unknown.add(scope);
    completion.reject(error("source_unknown"));
    drainOwner();
    absorbUnsupported(scope.factoryOriginal);
    throw error("source_unqualified");
  }
  return sender;
}
