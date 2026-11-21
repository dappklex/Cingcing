// Internal transport for the actual ContextProcess closure. Source checks and
// physical close evidence belong to that closure; packets are correlation data.
import { randomUUID } from "node:crypto";
import { pilotShape } from "./managed-pilot-profile.mjs";
import { controlError } from "./context-protocol.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  createOutboundOperationLedger,
} from "./managed-outbound-protocol.mjs";

const intrinsicThen = Promise.prototype.then;
const species = Object.freeze({ [Symbol.species]: Promise });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  Object.defineProperty(promise, "constructor", { value: species });
  Reflect.apply(intrinsicThen, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
const unavailable = (outcome = "not_submitted") =>
  controlError("context_control_failed", outcome);
const unknown = () => unavailable("outcome_unknown");
const mutation = (action) =>
  ["begin", "complete", "uncertain"].includes(action);
const admission = (action) => action === "prepare" || action === "begin";

export function createManagedOutboundFork({ post, alive }) {
  const ledger = createOutboundOperationLedger();
  const pending = new Map();
  let claimed = false,
    draining = false,
    sealed = false,
    lost = false,
    posting = false;

  function failDecision(flight, error) {
    if (flight.decided) return;
    flight.decided = true;
    clearTimeout(flight.timer);
    flight.decision.reject(error);
  }
  function markUnknown(flight) {
    if (pending.get(flight.frame.nonce) !== flight) return;
    ledger.markUnknown(flight.frame.nonce);
    flight.unknown = true;
    flight.wait.reject(unknown());
    failDecision(flight, unknown());
  }
  function age() {
    for (const nonce of ledger.expire(performance.now())) {
      const flight = pending.get(nonce);
      if (flight) markUnknown(flight);
    }
  }
  function finish(flight, result, error) {
    pending.delete(flight.frame.nonce);
    clearTimeout(flight.timer);
    flight.wait.resolve();
    if (error) flight.completion.reject(error);
    else flight.completion.resolve(result);
  }
  function send(record, action, input) {
    if (
      posting ||
      sealed ||
      lost ||
      !alive() ||
      (admission(action) && draining)
    )
      throw unavailable();
    posting = true;
    try {
      age();
      if (admission(action)) {
        if (!record.lineage()) throw unavailable();
        record.check();
      }
      if (sealed || lost || !alive() || (admission(action) && draining))
        throw unavailable();
      const { frame, deadline } = ledger.reserve(
        {
          ...record.header,
          nonce: randomUUID(),
          action,
          input,
        },
        performance.now(),
      );
      const decision = deferred(),
        completion = deferred(),
        wait = deferred();
      const flight = { frame, record, decision, completion, wait, deadline };
      pending.set(frame.nonce, flight);
      if (action === "begin") record.attempt = input;
      flight.timer = setTimeout(
        () => markUnknown(flight),
        Math.max(0, deadline - performance.now()),
      );
      try {
        post(frame, (error) => {
          if (error) markUnknown(flight);
        });
      } catch {
        markUnknown(flight);
      }
      return Object.freeze({
        nonce: frame.nonce,
        decision: decision.promise,
        completion: completion.promise,
      });
    } finally {
      posting = false;
    }
  }

  return Object.freeze({
    bind({ bootId, activationId, attachmentId, sourceKey, lineage, check }) {
      claimed = true;
      const record = {
        header: {
          channel: MANAGED_OUTBOUND_CHANNEL,
          version: 1,
          bootId,
          activationId,
          attachmentId,
          claimId: randomUUID(),
        },
        check,
        lineage,
      };
      const exactAttempt = () => {
        if (!record.attempt) throw unavailable();
        const { outboxId, targetDigest, attemptId } = record.attempt;
        return { outboxId, targetDigest, attemptId };
      };
      return Object.freeze({
        prepare() {
          const fact = lineage();
          if (!fact) throw unavailable();
          return send(record, "prepare", {
            sourceKey,
            dispatchId: fact.dispatchId,
          });
        },
        begin() {
          if (!record.prepared || record.attempt) throw unavailable();
          return send(record, "begin", {
            ...record.prepared,
            attemptId: randomUUID(),
            receiptId: randomUUID(),
          });
        },
        complete(input) {
          if (!pilotShape(input, ["externalMessageId"])) throw unavailable();
          return send(record, "complete", {
            ...exactAttempt(),
            receiptId: record.attempt.receiptId,
            externalMessageId: input.externalMessageId,
          });
        },
        uncertain(input) {
          if (!pilotShape(input, ["code"])) throw unavailable();
          return send(record, "uncertain", {
            ...exactAttempt(),
            code: input.code,
          });
        },
        lookup(input) {
          if (!pilotShape(input, ["operationNonce"])) throw unavailable();
          return send(record, "lookup", {
            ...exactAttempt(),
            operationNonce: input.operationNonce,
          });
        },
      });
    },
    receive(packet) {
      let observed;
      try {
        observed = ledger.receive(packet, performance.now());
      } catch {
        return;
      }
      const flight = pending.get(packet.nonce);
      if (!flight) return;
      const { action } = flight.frame;
      if (observed.error) {
        const error = controlError(
          observed.error.code,
          mutation(action) ? "outcome_unknown" : observed.error.outcome,
        );
        if (mutation(action) || observed.error.outcome === "outcome_unknown") {
          flight.unknown = true;
          flight.wait.reject(error);
        } else finish(flight, null, error);
        failDecision(flight, error);
        return;
      }
      const result = Object.freeze({ ...observed.result });
      // Completion always carries the observation, with no begin candidate.
      finish(flight, result);
      if (observed.reconciledNonce) {
        const original = pending.get(observed.reconciledNonce);
        if (original) {
          finish(original, result);
          failDecision(original, unknown());
        }
      }
      if (
        !observed.timely ||
        flight.decided ||
        performance.now() >= flight.deadline
      ) {
        failDecision(flight, unknown());
        return;
      }
      let decision = result;
      try {
        if (admission(action)) {
          if (draining || lost || !alive()) throw unknown();
          flight.record.check();
          if (
            draining ||
            lost ||
            !alive() ||
            performance.now() >= flight.deadline
          )
            throw unknown();
          if (action === "prepare" && result.state === "prepared")
            flight.record.prepared = {
              outboxId: result.outboxId,
              targetDigest: result.targetDigest,
            };
          if (action === "begin" && result.state === "sending") {
            ledger.consumeBegin(packet.nonce, performance.now());
            decision = Object.freeze({ ...result, grant: "send_once" });
          }
        }
      } catch {
        try {
          ledger.retire(flight.frame.claimId);
        } catch {}
        failDecision(flight, unknown());
        return;
      }
      flight.decided = true;
      flight.decision.resolve(decision);
    },
    lost() {
      lost = true;
      for (const flight of pending.values()) markUnknown(flight);
    },
    fence() {
      draining = true;
    },
    claimed: () => claimed,
    async drain() {
      draining = true;
      age();
      while (pending.size) {
        if (lost || [...pending.values()].some((flight) => flight.unknown))
          throw unknown();
        await Promise.all(
          [...pending.values()].map((flight) => flight.wait.promise),
        );
      }
      if (lost) throw unknown();
      sealed = true;
    },
  });
}
