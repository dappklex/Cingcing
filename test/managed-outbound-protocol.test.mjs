import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
const module = await import("../src/managed-outbound-protocol.mjs").catch(
  (e) => {
    if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
    return {};
  },
);
test("fixed protocol entrypoints exist before validation and correlation cases", () => {
  for (const key of [
    "validateOutboundRequest",
    "validateOutboundReply",
    "createOutboundOperationLedger",
  ])
    assert.equal(typeof module[key], "function");
});
const digest = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const base = () => ({
  channel: "managed-outbound-v1",
  version: 1,
  bootId: randomUUID(),
  activationId: "activation",
  attachmentId: "attachment",
  claimId: randomUUID(),
});
function req(head, action, input) {
  return { ...head, nonce: randomUUID(), action, input };
}
function reply(frame, result) {
  const { input, ...head } = frame;
  return { ...head, result };
}
function target(sourceKey = "source", long = false) {
  const id = long ? '"'.repeat(512) : "id";
  return {
    version: 1,
    projectId: id,
    channelId: id,
    agentId: id,
    conversationId: id,
    ownerId: id,
    endpointId: id,
    actorId: id,
    sourceKey,
    authorizationVersion: 3,
    approvalId: id,
    approvalRevision: 7,
    appId: id,
    brand: "feishu",
    externalChatId: id,
    chatType: "group",
    targetId: id,
    bindingRevision: 0,
  };
}
function prepared(frame, long = false) {
  const t = target(frame.input.sourceKey, long);
  return reply(frame, {
    state: "prepared",
    outboxId: "outbox",
    target: t,
    targetDigest: digest(t),
    text: long ? "\x01".repeat(200000) : "result",
  });
}
function ready() {
  const ledger = module.createOutboundOperationLedger(),
    head = base(),
    p = req(head, "prepare", { sourceKey: "source", dispatchId: "dispatch" });
  ledger.reserve(p, 0);
  ledger.receive(prepared(p), 1);
  return {
    ledger,
    head,
    p,
    begin: () =>
      req(head, "begin", {
        outboxId: "outbox",
        targetDigest: digest(target()),
        attemptId: randomUUID(),
        receiptId: randomUUID(),
      }),
  };
}
function sending(frame) {
  return reply(frame, {
    state: "sending",
    outboxId: frame.input.outboxId,
    attemptId: frame.input.attemptId,
    targetDigest: frame.input.targetDigest,
    grant: "send_once",
  });
}
test("exact fixed schemas accept maximum legal200000 byte escaping with full16KiB target budget margin", () => {
  const p = req(base(), "prepare", {
      sourceKey: "source",
      dispatchId: "dispatch",
    }),
    r = prepared(p, true);
  assert.doesNotThrow(() => module.validateOutboundRequest(p));
  assert.doesNotThrow(() => module.validateOutboundReply(r));
  const actual = Buffer.byteLength(JSON.stringify(r)),
    targetBytes = Buffer.byteLength(JSON.stringify(r.result.target));
  assert(targetBytes <= 16384);
  assert(actual + 16384 - targetBytes < 2 * 1024 * 1024);
  assert(actual > 1024 * 1024);
  assert.throws(() =>
    module.validateOutboundReply({
      ...r,
      result: { ...r.result, text: "x".repeat(200001) },
    }),
  );
});
test("getters proxies extra keys foreign methods and nonfinite fields refuse without invocation or reentry", () => {
  const p = req(base(), "prepare", {
    sourceKey: "source",
    dispatchId: "dispatch",
  });
  let calls = 0;
  const getter = { ...p };
  Object.defineProperty(getter, "input", {
    get() {
      calls++;
      return p.input;
    },
  });
  for (const value of [
    getter,
    new Proxy(p, {
      ownKeys() {
        calls++;
        return [];
      },
    }),
    { ...p, extra: true },
    { ...p, action: "send" },
    { ...p, version: NaN },
  ])
    assert.throws(() => module.validateOutboundRequest(value));
  assert.equal(calls, 0);
});
test("reserve response size before post: two tiny prepares consume4MiB and unknown retains all credit", () => {
  const l = module.createOutboundOperationLedger(),
    a = req(base(), "prepare", { sourceKey: "a", dispatchId: "a" }),
    b = req({ ...base(), bootId: a.bootId }, "prepare", {
      sourceKey: "b",
      dispatchId: "b",
    });
  l.reserve(a, 0);
  l.reserve(b, 0);
  assert.equal(l.snapshot().reservedBytes, 4 * 1024 * 1024);
  l.markUnknown(a.nonce);
  l.expire(5000);
  assert.equal(l.snapshot().flights, 2);
  assert.throws(() =>
    l.reserve(
      req({ ...base(), bootId: a.bootId }, "prepare", {
        sourceKey: "c",
        dispatchId: "c",
      }),
      5001,
    ),
  );
  l.receive(prepared(a), 6000);
  assert.equal(l.snapshot().reservedBytes, 2 * 1024 * 1024);
  assert.equal(l.snapshot().claims, 2);
});
test("only first timely original begin response is consumable once and all duplicates refuse", () => {
  const { ledger: l, begin } = ready(),
    b = begin();
  l.reserve(b, 2);
  l.receive(sending(b), 3);
  assert.equal(l.consumeBegin(b.nonce, 4).kind, "send_once");
  assert.throws(() => l.consumeBegin(b.nonce, 4));
  assert.throws(() => l.receive(sending(b), 4));
  assert.throws(() => l.reserve({ ...b, nonce: randomUUID() }, 4));
});
test("late original completes correlation but never restores expired or unknown begin decision", () => {
  for (const unknown of [false, true]) {
    const { ledger: l, begin } = ready(),
      b = begin();
    l.reserve(b, 2);
    if (unknown) l.markUnknown(b.nonce);
    else l.expire(5002);
    l.receive(sending(b), 6000);
    assert.equal(l.snapshot().flights, 0);
    assert.throws(() => l.consumeBegin(b.nonce, 6000));
  }
});
test("foreign nonce/header and changed target do not settle original flight", () => {
  const { ledger: l, begin } = ready(),
    b = begin();
  l.reserve(b, 2);
  for (const r of [
    { ...sending(b), nonce: randomUUID() },
    { ...sending(b), bootId: randomUUID() },
    { ...sending(b), claimId: randomUUID() },
    {
      ...sending(b),
      result: { ...sending(b).result, targetDigest: "f".repeat(64) },
    },
  ])
    assert.throws(() => l.receive(r, 3));
  assert.equal(l.snapshot().flights, 1);
  l.receive(sending(b), 3);
});
test("retirement refuses new begin but permits matching metadata and never turns uncertain into not_sent", () => {
  const { ledger: l, head, begin } = ready(),
    b = begin();
  l.reserve(b, 2);
  l.receive(sending(b), 3);
  l.retire(head.claimId);
  assert.throws(() => l.consumeBegin(b.nonce, 4));
  assert.throws(() => l.reserve(begin(), 4));
  const u = req(head, "uncertain", {
    outboxId: "outbox",
    attemptId: b.input.attemptId,
    targetDigest: b.input.targetDigest,
    code: "TIMEOUT",
  });
  l.reserve(u, 4);
  l.receive(
    reply(u, {
      state: "uncertain",
      outboxId: "outbox",
      attemptId: b.input.attemptId,
      targetDigest: b.input.targetDigest,
    }),
    5,
  );
  const c = req(head, "complete", {
    ...b.input,
    externalMessageId: "actual-id",
  });
  l.reserve(c, 6);
  l.receive(reply(c, { state: "sent", ...c.input }), 7);
  assert.equal(l.snapshot().flights, 0);
});
test("row alone or mismatched operation digest cannot discharge an original mutation", () => {
  const { ledger: l, head, begin } = ready(),
    b = begin();
  l.reserve(b, 2);
  l.receive(sending(b), 3);
  const c = req(head, "complete", { ...b.input, externalMessageId: "message" });
  const issued = l.reserve(c, 4);
  l.expire(5004);
  const q = req(head, "lookup", {
    outboxId: "outbox",
    attemptId: b.input.attemptId,
    targetDigest: b.input.targetDigest,
    operationNonce: c.nonce,
  });
  l.reserve(q, 5005);
  const r = reply(q, {
    outboxId: "outbox",
    attemptId: b.input.attemptId,
    targetDigest: b.input.targetDigest,
    state: "sent",
    receipt: {
      attemptId: b.input.attemptId,
      targetDigest: b.input.targetDigest,
      receiptId: b.input.receiptId,
      externalMessageId: "message",
    },
    operation: null,
  });
  l.receive(r, 5006);
  assert.equal(l.snapshot().flights, 1);
  const q2 = { ...q, nonce: randomUUID() };
  l.reserve(q2, 5007);
  assert.throws(() =>
    l.receive(
      reply(q2, {
        ...r.result,
        operation: {
          nonce: c.nonce,
          payloadDigest: "f".repeat(64),
          state: "completed",
        },
      }),
      5008,
    ),
  );
  assert.equal(l.snapshot().flights, 2);
  l.receive(
    reply(q2, {
      ...r.result,
      operation: {
        nonce: c.nonce,
        payloadDigest: issued.payloadDigest,
        state: "completed",
      },
    }),
    5009,
  );
  assert.equal(l.snapshot().flights, 0);
});
test("unknown two flights per claim never release credits or admit an unbounded reconcile queue", () => {
  const { ledger: l, head, begin } = ready(),
    b = begin();
  l.reserve(b, 2);
  l.markUnknown(b.nonce);
  const q = req(head, "lookup", {
    outboxId: "outbox",
    attemptId: b.input.attemptId,
    targetDigest: b.input.targetDigest,
    operationNonce: b.nonce,
  });
  l.reserve(q, 3);
  l.markUnknown(q.nonce);
  assert.throws(() => l.reserve({ ...q, nonce: randomUUID() }, 4));
  assert.equal(l.snapshot().flights, 2);
  assert.equal(l.snapshot().reservedBytes, 65536);
  l.retire(head.claimId);
  assert.throws(() => l.archiveRetiredClaim(head.claimId));
});
test("bounded tombstones refuse admission rather than evict retired identities", () => {
  const l = module.createOutboundOperationLedger();
  let first;
  const bootId = randomUUID();
  for (let i = 0; i < 128; i++) {
    const p = req({ ...base(), bootId }, "prepare", {
      sourceKey: "s" + i,
      dispatchId: "d" + i,
    });
    first ??= p;
    l.reserve(p, 2 * i);
    l.receive(reply(p, { state: "not_ready" }), 2 * i + 1);
    l.retire(p.claimId);
    l.archiveRetiredClaim(p.claimId);
  }
  assert.equal(l.snapshot().tombstones, 128);
  assert.throws(() =>
    l.reserve(
      req({ ...base(), bootId }, "prepare", {
        sourceKey: "new",
        dispatchId: "new",
      }),
      256,
    ),
  );
  assert.throws(() => l.reserve({ ...first, nonce: randomUUID() }, 256));
});

test("a wire refusal alone cannot prove a posted begin left no durable attempt", () => {
  const { ledger, head, begin } = ready();
  const b = begin();
  const issued = ledger.reserve(b, 2);
  const { input, ...header } = b;
  ledger.receive(
    {
      ...header,
      error: { code: "storage_unavailable", outcome: "not_submitted" },
    },
    3,
  );
  assert.equal(ledger.snapshot().flights, 1);
  ledger.retire(head.claimId);
  assert.throws(() => ledger.archiveRetiredClaim(head.claimId), {
    code: "outbound_conflict",
  });
  assert.throws(() => ledger.consumeBegin(b.nonce, 3), {
    code: "outbound_conflict",
  });
  const lookup = req(head, "lookup", {
    outboxId: input.outboxId,
    attemptId: input.attemptId,
    targetDigest: input.targetDigest,
    operationNonce: b.nonce,
  });
  ledger.reserve(lookup, 4);
  ledger.receive(
    reply(lookup, {
      outboxId: input.outboxId,
      attemptId: null,
      targetDigest: input.targetDigest,
      state: "pending",
      receipt: null,
      operation: {
        nonce: b.nonce,
        payloadDigest: issued.payloadDigest,
        state: "completed",
      },
    }),
    5,
  );
  ledger.archiveRetiredClaim(head.claimId);
  assert.deepEqual(ledger.snapshot(), {
    claims: 0,
    flights: 0,
    reservedBytes: 0,
    tombstones: 1,
  });
});

test("lookup traffic cannot exhaust the receipt operation allowance", () => {
  const { ledger, head, begin } = ready();
  const b = begin();
  ledger.reserve(b, 2);
  ledger.receive(sending(b), 3);
  ledger.consumeBegin(b.nonce, 4);
  const { outboxId, attemptId, targetDigest } = b.input;
  for (let i = 0; i < module.OUTBOUND_LIMITS.repeatsPerAction; i++) {
    const q = req(head, "lookup", {
      outboxId,
      attemptId,
      targetDigest,
      operationNonce: null,
    });
    ledger.reserve(q, 5);
    ledger.receive(
      reply(q, {
        outboxId,
        attemptId,
        targetDigest,
        state: "sending",
        receipt: null,
        operation: null,
      }),
      5,
    );
  }
  assert.throws(
    () =>
      ledger.reserve(
        req(head, "lookup", {
          outboxId,
          attemptId,
          targetDigest,
          operationNonce: null,
        }),
        5,
      ),
    { code: "capacity_exhausted" },
  );
  const complete = req(head, "complete", {
    ...b.input,
    externalMessageId: "late-exact-receipt",
  });
  ledger.reserve(complete, 6);
  ledger.receive(reply(complete, { state: "sent", ...complete.input }), 7);
  assert.equal(ledger.snapshot().flights, 0);
});

test("a late or duplicate preparation cannot be used to begin a fresh attempt", () => {
  const l = module.createOutboundOperationLedger();
  const head = base();
  const p = req(head, "prepare", {
    sourceKey: "source",
    dispatchId: "dispatch",
  });
  l.reserve(p, 0);
  assert.equal(l.receive(prepared(p), 5000).timely, false);
  const b = req(head, "begin", {
    outboxId: "outbox",
    targetDigest: digest(target()),
    attemptId: randomUUID(),
    receiptId: randomUUID(),
  });
  assert.throws(() => l.reserve(b, 5000), { code: "outbound_conflict" });
  assert.throws(() => l.reserve(p, 5000), { code: "outbound_conflict" });
  const fresh = { ...p, nonce: randomUUID() };
  l.reserve(fresh, 5001);
  l.receive(prepared(fresh), 5002);
  l.reserve(b, 5003);
  assert.throws(() => l.consumeBegin(b.nonce, 5004), {
    code: "outbound_conflict",
  });
});

test("four retained flights on two exact claims stay bounded during IPC loss", () => {
  const l = module.createOutboundOperationLedger();
  const one = base(),
    two = { ...base(), bootId: one.bootId };
  for (const [head, sourceKey] of [
    [one, "a"],
    [two, "b"],
  ]) {
    const p = req(head, "prepare", { sourceKey, dispatchId: sourceKey });
    l.reserve(p, 0);
    l.receive(prepared(p), 0);
    const b = req(head, "begin", {
      outboxId: "outbox",
      targetDigest: digest(target(sourceKey)),
      attemptId: randomUUID(),
      receiptId: randomUUID(),
    });
    l.reserve(b, 0);
    l.markUnknown(b.nonce);
    const { outboxId, attemptId, targetDigest } = b.input;
    const q = req(head, "lookup", {
      outboxId,
      attemptId,
      targetDigest,
      operationNonce: b.nonce,
    });
    l.reserve(q, 0);
    l.markUnknown(q.nonce);
  }
  assert.deepEqual(l.snapshot(), {
    claims: 2,
    flights: 4,
    reservedBytes: 4 * 32768,
    tombstones: 0,
  });
  assert.deepEqual(l.expire(5000), []);
  assert.equal(l.snapshot().flights, 4);
});

test("a conflicting duplicate begin reply disarms an unconsumed candidate", () => {
  const { ledger, begin } = ready();
  const b = begin();
  ledger.reserve(b, 2);
  ledger.receive(sending(b), 3);
  const contradictory = sending(b);
  delete contradictory.result.grant;
  contradictory.result.state = "already_begun";
  assert.throws(() => ledger.receive(contradictory, 4), {
    code: "outbound_conflict",
  });
  assert.throws(() => ledger.consumeBegin(b.nonce, 5), {
    code: "outbound_conflict",
  });
});

test("reservation captures immutable post data and an accessor cannot reenter the ledger", () => {
  const ledger = module.createOutboundOperationLedger();
  const frame = req(base(), "prepare", {
    sourceKey: "source",
    dispatchId: "dispatch",
  });
  const issue = ledger.reserve(frame, 0);
  assert.equal(
    issue.payloadDigest,
    module.outboundOperationDigest(issue.frame),
  );
  frame.input.sourceKey = "replacement";
  assert.equal(issue.frame.input.sourceKey, "source");
  assert(Object.isFrozen(issue.frame) && Object.isFrozen(issue.frame.input));
  let reentered = false;
  const hostile = { ...frame };
  Object.defineProperty(hostile, "input", {
    get() {
      reentered = true;
      ledger.markUnknown(frame.nonce);
      return frame.input;
    },
  });
  assert.throws(() => ledger.reserve(hostile, 1), { code: "invalid_frame" });
  assert.equal(reentered, false);
  assert.equal(ledger.receive(prepared(issue.frame), 1).timely, true);
});
