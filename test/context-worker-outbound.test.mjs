import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import * as context from "../src/context-process.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  OUTBOUND_LIMITS,
} from "../src/managed-outbound-protocol.mjs";
import { MANAGED_ROUTE_CHANNEL } from "../src/context-protocol.mjs";
import { workerInteractiveFixture } from "./helpers/context-worker-interactive-fixture.mjs";

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

async function outboundFixture(t, { maxResult = false } = {}) {
  if (maxResult) {
    const fork = childProcess.fork;
    const preload = fileURLToPath(
      new URL("./fixtures/context-outbound-max-result.mjs", import.meta.url),
    );
    t.mock.method(childProcess, "fork", (path, args, options) =>
      fork(path, args, { ...options, execArgv: ["--import", preload] }),
    );
    syncBuiltinESMExports();
  }
  let child, inject;
  const held = new Map();
  const requests = [];
  const observers = new Map();
  let onPost;
  const f = await workerInteractiveFixture(t, "worker-normal", {
    observeWorker(process) {
      child = process;
      const emit = child.emit.bind(child);
      inject = (packet) => emit("message", packet);
      child.emit = (event, ...args) => {
        const [packet] = args;
        const observe =
          event === "message" &&
          observers.get(packet?.channel + ":" + packet?.action);
        if (observe) {
          held.set(packet.nonce, () => emit(event, ...args));
          observe(packet);
          return true;
        }
        return emit(event, ...args);
      };
      const send = child.send.bind(child);
      child.send = (packet, ...args) => {
        requests.push(packet);
        onPost?.(packet);
        return send(packet, ...args);
      };
    },
  });
  await f.declare();
  const route = context.claimContextManagedRouteService(f.service);
  const activation = route.inspect(
    { relay: f.relay, attachment: f.attachment, activationId: "outbound-test" },
    () => {},
  );
  await activation.decision;
  await route.enrollFresh(activation.association).decision;
  function hold(action, channel = MANAGED_OUTBOUND_CHANNEL) {
    return new Promise((resolve, reject) => {
      const key = channel + ":" + action;
      const timeout = realSetTimeout(() => {
        observers.delete(key);
        reject(new Error("Missing test IPC reply for " + action));
      }, 4000);
      observers.set(key, (packet) => {
        observers.delete(key);
        realClearTimeout(timeout);
        resolve(packet);
      });
    });
  }
  function release(nonce) {
    const deliver = held.get(nonce);
    assert.ok(deliver);
    held.delete(nonce);
    deliver();
  }
  const heldAdmission = hold("dispatch", MANAGED_ROUTE_CHANNEL);
  const sourceKey = "outbound";
  const accepted = route.dispatchPilot(
    activation.association,
    { sourceKey, body: "synthetic current input", references: [] },
    () => {},
  );
  const source = context.claimContextManagedOutboundSource({
    service: f.service,
    routeAssociation: activation.association,
    sourceKey,
  });
  assert.equal(typeof context.claimContextManagedOutboundBridge, "function");
  const bridge = context.claimContextManagedOutboundBridge({
    service: f.service,
    source,
  });
  const wireAdmission = await heldAdmission;
  assert.throws(() => bridge.prepare(), { outcome: "not_submitted" });
  assert.equal(
    requests.some((r) => r.channel === MANAGED_OUTBOUND_CHANNEL),
    false,
  );
  release(wireAdmission.nonce);
  const receipt = await accepted.completion;
  const end = performance.now() + 8000;
  for (;;) {
    const status = await f.service.control("managedStatus", {
      dispatchId: receipt.dispatchId,
    });
    if (status.state === "completed") break;
    assert.ok(performance.now() < end, JSON.stringify(status));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return {
    ...f,
    child,
    inject,
    bridge,
    requests,
    source,
    hold,
    release,
    beforePost(observer) {
      onPost = observer;
    },
    async retire() {
      await f.relay.retireApproval({
        approvalId: "approval",
        reason: "operator_stop",
      });
    },
  };
}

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
