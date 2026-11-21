import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as context from "../src/context-process.mjs";
import { MANAGED_ROUTE_CHANNEL } from "../src/context-protocol.mjs";
import { workerInteractiveFixture } from "./helpers/context-worker-interactive-fixture.mjs";

const channel = "managed-outbound-ready-v1";
const unavailable = { code: "activation_unconfirmed" };

async function setup(
  t,
  {
    holdAck = false,
    holdNotice = false,
    rollback = false,
    check = () => {},
  } = {},
) {
  let child, dispatchAck;
  const notice = Promise.withResolvers();
  const fault = Promise.withResolvers();
  const observed = [];
  if (rollback) {
    const fork = childProcess.fork;
    const preload = fileURLToPath(
      new URL(
        "./fixtures/context-outbound-ready-rollback.mjs",
        import.meta.url,
      ),
    );
    t.mock.method(childProcess, "fork", (path, args, options) =>
      fork(path, args, { ...options, execArgv: ["--import", preload] }),
    );
    syncBuiltinESMExports();
  }
  const fixture = await workerInteractiveFixture(t, "worker-normal", {
    observeWorker(worker) {
      child = worker;
      const emit = child.emit.bind(child);
      child.emit = (event, ...args) => {
        const [frame] = args;
        if (event === "message") {
          if (frame?.fixtureFault === "outbound-rollback") fault.resolve();
          if (
            holdAck &&
            frame?.channel === MANAGED_ROUTE_CHANNEL &&
            frame.action === "dispatch"
          ) {
            dispatchAck = () => emit(event, ...args);
            return true;
          }
          if (frame?.channel === channel) {
            observed.push(frame);
            notice.resolve(frame);
            if (holdNotice) return true;
          }
        }
        return emit(event, ...args);
      };
    },
  });
  await fixture.declare();
  const { service, relay, attachment } = fixture;
  const route = context.claimContextManagedRouteService(service);
  const activation = route.inspect(
    { relay, attachment, activationId: "ready-fixture" },
    () => {},
  );
  await activation.decision;
  await route.enrollFresh(activation.association).decision;
  const sourceKey = "ready-source";
  const packet = route.dispatchPilot(
    activation.association,
    {
      sourceKey,
      body: "fixture input",
      references: [],
    },
    check,
  );
  const source = context.claimContextManagedOutboundSource({
    service,
    routeAssociation: activation.association,
    sourceKey,
  });
  return {
    ...fixture,
    route,
    activation,
    packet,
    source,
    observed,
    fault: fault.promise,
    deliver(frame) {
      holdNotice = false;
      child.emit("message", frame);
    },
    releaseAck() {
      assert(dispatchAck);
      holdAck = false;
      dispatchAck();
    },
    wait: () => context.waitContextManagedOutboundReady({ service, source }),
    async wireNotice() {
      return Promise.race([
        notice.promise,
        delay(holdAck ? 4500 : 12000, undefined, { ref: false }).then(() =>
          assert.fail("missing original committed outbox notice"),
        ),
      ]);
    },
  };
}

test("original worker emits once after canonical commit and early notice waits for the first decision", async (t) => {
  const f = await setup(t, { holdAck: true });
  const notice = await f.wireNotice();
  assert.deepEqual(
    Object.keys(notice).sort(),
    [
      "activationId",
      "attachmentId",
      "bootId",
      "channel",
      "dispatchId",
      "sourceKey",
      "version",
    ].sort(),
  );
  assert.throws(f.wait, unavailable);
  f.releaseAck();
  const dispatch = await f.packet.decision;
  assert.equal(dispatch.dispatchId, notice.dispatchId);
  await f.wait();
  assert.throws(f.wait, unavailable);
  const bridge = context.claimContextManagedOutboundBridge({
    service: f.service,
    source: f.source,
  });
  const prepared = await bridge.prepare().decision;
  assert.equal(prepared.state, "prepared");
  assert.equal(prepared.target.sourceKey, notice.sourceKey);
  assert.equal(typeof prepared.outboxId, "string");
  assert.equal(typeof prepared.text, "string");
  assert.equal(f.observed.length, 1);
  f.deliver(notice);
  assert.throws(f.wait, unavailable);
});

test("wrong notice identity does not wake the exact source and retirement fences the held notice", async (t) => {
  const f = await setup(t, { holdNotice: true });
  const notice = await f.wireNotice();
  await f.packet.decision;
  const waiter = f.wait();
  const pending = Symbol("pending");
  for (const patch of [
    { bootId: "foreign" },
    { attachmentId: "foreign" },
    { activationId: "foreign" },
    { sourceKey: "foreign" },
    { dispatchId: "foreign" },
    { text: "foreign" },
  ]) {
    f.deliver({ ...notice, ...patch });
    assert.equal(
      await Promise.race([waiter, Promise.resolve(pending)]),
      pending,
    );
  }
  assert.throws(
    () =>
      context.waitContextManagedOutboundReady({
        service: f.service,
        source: { ...f.source },
      }),
    unavailable,
  );
  await f.relay.retire({ attachment: f.attachment, reason: "closed" });
  await assert.rejects(waiter, unavailable);
  f.deliver(notice);
  assert.throws(f.wait, unavailable);
});

test("a genuine early notice and late dispatch ACK never create a ready decision", async (t) => {
  const f = await setup(t, { holdAck: true });
  const frame = await f.wireNotice();
  await assert.rejects(f.packet.decision, { outcome: "outcome_unknown" });
  f.releaseAck();
  assert.equal((await f.packet.completion).dispatchId, frame.dispatchId);
  f.deliver(frame);
  assert.throws(f.wait, unavailable);
});

test("a notice arriving inside the registration guard cannot escape its refusal", async (t) => {
  let onCheck = () => {};
  const f = await setup(t, { holdNotice: true, check: () => onCheck() });
  const frame = await f.wireNotice();
  await f.packet.decision;
  onCheck = () => {
    onCheck = () => {};
    f.deliver(frame);
    throw new Error("synthetic original guard refusal");
  };
  await assert.rejects(f.wait(), unavailable);
  assert.throws(f.wait, unavailable);
});

test("rollback after canonical result and outbox inserts emits no notice", async (t) => {
  const f = await setup(t, { rollback: true });
  const admission = await f.packet.decision;
  await f.fault;
  const state = await f.service.control("managedStatus", {
    dispatchId: admission.dispatchId,
  });
  assert.notEqual(state.state, "completed");
  assert.equal(f.observed.length, 0);
  const bridge = context.claimContextManagedOutboundBridge({
    service: f.service,
    source: f.source,
  });
  assert.deepEqual(await bridge.prepare().decision, { state: "not_ready" });
});

test("a lost notice expires the only waiter and late delivery cannot rearm it", async (t) => {
  const f = await setup(t, { holdNotice: true });
  const frame = await f.wireNotice();
  await f.packet.decision;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const waiter = f.wait();
    t.mock.timers.tick(900000);
    await assert.rejects(waiter, unavailable);
  } finally {
    t.mock.timers.reset();
  }
  f.deliver(frame);
  assert.throws(f.wait, unavailable);
});

test("close settles the held waiter and a new fork cannot consume the old source", async (t) => {
  const f = await setup(t, { holdNotice: true });
  await f.packet.decision;
  const waiter = f.wait();
  await f.relay.close();
  await assert.rejects(waiter, unavailable);
  assert.throws(f.wait, unavailable);
  const reopened = await context.startContextProcess({
    databasePath: join(f.base, "source.sqlite"),
  });
  try {
    assert.throws(
      () =>
        context.waitContextManagedOutboundReady({
          service: reopened,
          source: f.source,
        }),
      unavailable,
    );
  } finally {
    await reopened.close();
  }
});
