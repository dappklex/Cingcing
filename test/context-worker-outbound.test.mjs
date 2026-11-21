import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as context from "../src/context-process.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  OUTBOUND_LIMITS,
} from "../src/managed-outbound-protocol.mjs";
import { outboundFixture } from "./helpers/context-worker-outbound-fixture.mjs";

test("real outbound fork handles all five original operations and late metadata after retire", async (t) => {
  const f = await outboundFixture(t),
    { bridge } = f;
  assert.throws(() =>
    context.claimContextManagedOutboundBridge({
      service: { ...f.service },
      source: f.source,
    }),
  );
  assert.throws(() =>
    context.claimContextManagedOutboundBridge({
      service: f.service,
      source: {},
    }),
  );
  await assert.rejects(f.service.control("prepareOutbound", {}));
  const prepared = await bridge.prepare().decision;
  assert.equal(prepared.state, "prepared");
  assert.equal(prepared.target.sourceKey, "outbound");
  assert.equal(typeof prepared.text, "string");
  const begin = bridge.begin();
  const decision = await begin.decision;
  assert.equal(decision.grant, "send_once");
  assert.equal((await begin.completion).grant, undefined);
  assert.throws(() => bridge.begin());
  await f.retire();
  assert.throws(() => bridge.prepare());
  const uncertain = await bridge.uncertain({ code: "TIMEOUT" }).decision;
  assert.equal(uncertain.state, "uncertain");
  const completed = bridge.complete({
    externalMessageId: "exact-synthetic-receipt",
  });
  assert.equal((await completed.decision).state, "sent");
  const lookup = await bridge.lookup({ operationNonce: null }).decision;
  assert.equal(lookup.receipt.externalMessageId, "exact-synthetic-receipt");
  assert.equal(lookup.grant, undefined);
  assert.deepEqual(
    f.requests
      .filter((x) => x.channel === MANAGED_OUTBOUND_CHANNEL)
      .map((x) => x.action),
    ["prepare", "begin", "uncertain", "complete", "lookup"],
  );
});

test("retirement before begin posts nothing, including on a previously prepared claim", async (t) => {
  const f = await outboundFixture(t);
  await f.bridge.prepare().decision;
  await f.retire();
  assert.throws(() => f.bridge.begin());
  assert.throws(() => f.bridge.prepare());
  assert.throws(() => f.bridge.complete({ externalMessageId: "wrong" }));
  assert.equal(
    f.requests.some((r) => r.action === "begin"),
    false,
  );
});

test("retirement before the original begin reply prevents the grant but preserves its completion", async (t) => {
  const f = await outboundFixture(t);
  await f.bridge.prepare().decision;
  const waiting = f.hold("begin");
  const begin = f.bridge.begin();
  await waiting;
  await f.retire();
  f.release(begin.nonce);
  await assert.rejects(begin.decision, { outcome: "outcome_unknown" });
  assert.equal((await begin.completion).state, "sending");
  assert.equal((await begin.completion).grant, undefined);
  assert.throws(() => f.bridge.begin());
  assert.equal(
    (await f.bridge.uncertain({ code: "AUTHORITY_REVOKED" }).decision).state,
    "uncertain",
  );
  assert.equal(f.requests.filter((r) => r.action === "begin").length, 1);
});

test("child refuses a well-formed foreign claim and the parent will not credit a foreign reply", async (t) => {
  const f = await outboundFixture(t);
  const prepared = await f.bridge.prepare().decision;
  const prepare = f.requests.find(
    (r) => r.channel === MANAGED_OUTBOUND_CHANNEL,
  );
  const waitingForeign = f.hold("begin");
  await new Promise((resolve, reject) => {
    f.child.send(
      {
        ...prepare,
        action: "begin",
        nonce: randomUUID(),
        claimId: randomUUID(),
        input: {
          outboxId: prepared.outboxId,
          targetDigest: prepared.targetDigest,
          attemptId: randomUUID(),
          receiptId: randomUUID(),
        },
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });
  const foreign = await waitingForeign;
  assert.deepEqual(foreign.error, {
    code: "outbound_conflict",
    outcome: "not_submitted",
  });
  const waiting = f.hold("begin");
  const begin = f.bridge.begin();
  const wire = await waiting;
  let settled = false;
  void begin.decision.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  f.inject({ ...wire, claimId: foreign.claimId });
  await Promise.resolve();
  assert.equal(settled, false);
  f.release(begin.nonce);
  assert.equal((await begin.decision).grant, "send_once");
  await f.bridge.uncertain({ code: "OBSERVER_UNCONFIRMED" }).decision;
});

test("the actual fork returns the full maximum canonical result despite worst JSON escaping", async (t) => {
  const f = await outboundFixture(t, { maxResult: true });
  const waiting = f.hold("prepare");
  const prepare = f.bridge.prepare();
  const reply = await waiting;
  f.release(prepare.nonce);
  const size = Buffer.byteLength(JSON.stringify(reply));
  assert.ok(size > 1_200_000 && size <= OUTBOUND_LIMITS.prepareReplyBytes);
  assert.throws(() => f.bridge.prepare());
  assert.equal(f.requests.filter((r) => r.action === "prepare").length, 1);
  const result = await prepare.decision;
  assert.equal(result.text, "\x01".repeat(200000));
});

test("generic close fences the first outbound post even during synchronous close reentry", async (t) => {
  const f = await outboundFixture(t);
  f.beforePost((request) => {
    if (request.action === "close")
      assert.throws(() => f.bridge.prepare(), { outcome: "not_submitted" });
  });
  const closed = once(f.child, "close");
  await Promise.all([f.service.control("close"), closed]);
  assert.equal(
    f.requests.some((r) => r.channel === MANAGED_OUTBOUND_CHANNEL),
    false,
  );
});

test("lost original begin reply reconciles only original completion, never returns a grant", async (t) => {
  const f = await outboundFixture(t),
    { bridge } = f;
  await bridge.prepare().decision;
  const held = f.hold("begin");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const begin = bridge.begin();
  const wire = await held;
  f.inject({
    ...wire,
    nonce: "00000000-0000-4000-8000-000000000000",
  });
  t.mock.timers.tick(5001);
  t.mock.timers.reset();
  const closing = f.service.control("close");
  await assert.rejects(closing, { outcome: "outcome_unknown" });
  assert.equal(
    f.requests.some((x) => x.action === "close"),
    false,
  );
  const query = await bridge.lookup({ operationNonce: begin.nonce }).decision;
  assert.equal(query.state, "sending");
  assert.equal(query.operation.state, "completed");
  assert.equal(query.grant, undefined);
  await assert.rejects(begin.decision, { outcome: "outcome_unknown" });
  assert.equal((await begin.completion).grant, undefined);
  f.release(begin.nonce);
  await bridge.uncertain({ code: "OBSERVER_UNCONFIRMED" }).decision;
});

test("normal close waits for the held original receipt on both close surfaces", async (t) => {
  const f = await outboundFixture(t),
    { bridge } = f;
  await bridge.prepare().decision;
  await bridge.begin().decision;
  const held = f.hold("complete");
  const completion = bridge.complete({ externalMessageId: "on-close" });
  await held;
  const a = f.service.close();
  const b = f.service.control("close");
  assert.equal(
    f.requests.some((x) => x.action === "close"),
    false,
  );
  assert.throws(() => bridge.prepare());
  const closed = once(f.child, "close");
  f.release(completion.nonce);
  assert.equal((await completion.completion).state, "sent");
  await Promise.all([a, b, closed]);
  assert.equal(f.requests.filter((x) => x.action === "close").length, 1);
});

test("receipt timeout retains the original and bounds reconciliation without another write", async (t) => {
  const f = await outboundFixture(t);
  await f.bridge.prepare().decision;
  await f.bridge.begin().decision;
  const held = f.hold("complete");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const complete = f.bridge.complete({ externalMessageId: "held-receipt" });
  await held;
  const closing = f.service.close();
  t.mock.timers.tick(OUTBOUND_LIMITS.decisionMs + 1);
  t.mock.timers.reset();
  await assert.rejects(closing, { outcome: "outcome_unknown" });
  await assert.rejects(complete.decision, { outcome: "outcome_unknown" });
  assert.equal(
    f.requests.some((r) => r.action === "close"),
    false,
  );
  const waiting = f.hold("lookup");
  const lookup = f.bridge.lookup({ operationNonce: complete.nonce });
  const wire = await waiting;
  assert.throws(() => f.bridge.lookup({ operationNonce: complete.nonce }), {
    code: "capacity_exhausted",
  });
  const wrong = {
    ...wire,
    result: {
      ...wire.result,
      operation: { ...wire.result.operation, payloadDigest: "a".repeat(64) },
    },
  };
  f.inject(wrong);
  await assert.rejects(f.service.close(), { outcome: "outcome_unknown" });
  assert.equal(f.requests.filter((r) => r.action === "lookup").length, 1);
  assert.equal(f.requests.filter((r) => r.action === "complete").length, 1);
  f.release(lookup.nonce);
  assert.equal((await lookup.decision).operation.state, "completed");
  assert.equal(
    (await complete.completion).receipt.externalMessageId,
    "held-receipt",
  );
  f.release(complete.nonce);
  await f.service.close();
  assert.equal(f.requests.filter((r) => r.action === "close").length, 1);
});
