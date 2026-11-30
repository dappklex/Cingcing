import test from "node:test";
import assert from "node:assert/strict";
import {
  createFixtureIngressCursor,
  fixtureWakeIndex,
  wakeFixtureWorker,
} from "./fixtures/isolated-feishu-ingress.mjs";

test("a successor starts after the last explicit event on the shared fixture gate", () => {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  Atomics.store(gate, 0, 1);
  const nextInput = createFixtureIngressCursor(gate, Atomics.load(gate, 0));

  assert.equal(nextInput(), null);
  Atomics.add(gate, 0, 1);
  wakeFixtureWorker(gate);
  assert.equal(nextInput(), 2);
  assert.equal(nextInput(), null);
});

test("a fixture event posted between allocation and SDK start is still new", () => {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  Atomics.store(gate, 0, 4);
  const allocatedAt = Atomics.load(gate, 0);
  Atomics.add(gate, 0, 1);
  wakeFixtureWorker(gate);

  const nextInput = createFixtureIngressCursor(gate, allocatedAt);
  assert.equal(nextInput(), 5);
  assert.equal(nextInput(), null);
});

test("a stop wake unblocks a waiter without advancing the business input counter", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const waitedAt = Atomics.load(gate, fixtureWakeIndex);
  const waiting = Atomics.waitAsync(gate, fixtureWakeIndex, waitedAt);
  assert.equal(waiting.async, true);
  wakeFixtureWorker(gate);

  assert.equal(Atomics.load(gate, 0), 0);
  assert.equal(Atomics.load(gate, fixtureWakeIndex), waitedAt + 1);
  assert.equal(await waiting.value, "ok");
});
