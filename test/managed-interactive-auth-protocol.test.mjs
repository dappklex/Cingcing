import test from "node:test";
import assert from "node:assert/strict";
import {
  INTERACTIVE_AUTH_CHANNEL,
  interactiveAuthFrame,
  interactiveAuthWire,
} from "../src/managed-interactive-auth-protocol.mjs";
import {
  claimContextInteractiveProvider,
  claimContextInteractiveRun,
} from "../src/context-control.mjs";
import { createWorkerCodexInteractiveSession } from "../src/codex-interactive-auth.mjs";
const base = {
  channel: INTERACTIVE_AUTH_CHANNEL,
  version: 1,
  bootId: "boot",
  attachmentId: "attachment",
  sourceId: "source",
  nonce: "nonce",
};
test("private channel rejects unknown/inherited actions and malformed receipts with fixed errors", () => {
  for (const frame of [
    { ...base, action:"scopeCheck", runId:"run", grantDeadline:100, stage:"ready" },
    { ...base, action:"scopeCheck", runId:"run", stage:"beforeLogin" },
    { ...base, action:"scopeChecked", runId:"run", stage:"beforeThread", accountPredicate:{} },
    { ...base, action: "toString" },
    { ...base, action: "__proto__" },
    { ...base, action: "ready", ready: true },
    { ...base, action: "declared", ok: "true" },
    { ...base, action: "declared", ok: true, token: "injected" },
    { ...base, version: 2, action: "declared", ok: true },
  ])
    assert.throws(
      () => interactiveAuthFrame(frame),
      (e) => e.code === "policy_unavailable",
    );
});
test("private channel refuses getters and proxies before evaluating caller code", () => {
  let calls = 0;
  const frame = { ...base, action: "declared", ok: true };
  Object.defineProperty(frame, "ok", {
    get() {
      calls++;
      throw Error("must not run");
    },
    enumerable: true,
  });
  assert.throws(
    () => interactiveAuthFrame(frame),
    (e) => e.code === "policy_unavailable",
  );
  const p = new Proxy(
    { ...base, action: "declared", ok: true },
    {
      getOwnPropertyDescriptor() {
        calls++;
        throw Error("must not run");
      },
    },
  );
  assert.throws(
    () => interactiveAuthFrame(p),
    (e) => e.code === "policy_unavailable",
  );
  assert.equal(calls, 0);
});
test("wire snapshot is immutable detached own data with no inherited serialization hook", () => {
  const frame = { ...base, action: "declared", ok: true },
    wire = interactiveAuthWire(frame);
  let reads = 0;
  Object.defineProperty(frame, "ok", {
    get() {
      reads++;
      throw Error("late getter must not run");
    },
    enumerable: true,
  });
  assert.equal(Object.getPrototypeOf(wire), null);
  assert.ok(Object.isFrozen(wire));
  assert.equal(JSON.parse(JSON.stringify(wire)).ok, true);
  assert.equal(reads, 0);
  assert.throws(() => {
    wire.ok = false;
  }, TypeError);
});
test("serialized/copied worker runs and providers cannot mint authenticated open", () => {
  assert.throws(
    () =>
      claimContextInteractiveProvider({ mode: "interactive", auth: "ready" }),
    (e) => e.code === "policy_unavailable",
  );
  assert.throws(
    () => claimContextInteractiveRun({ run: {} }),
    (e) => e.code === "policy_unavailable",
  );
  assert.throws(
    () => createWorkerCodexInteractiveSession({ run: {} }),
    (e) => e.code === "policy_unavailable",
  );
  let calls = 0;
  const input = {};
  Object.defineProperty(input, "run", {
    get() {
      calls++;
      throw Error("must not run");
    },
    enumerable: true,
  });
  assert.throws(
    () => claimContextInteractiveRun(input),
    (e) => e.code === "policy_unavailable",
  );
  assert.equal(calls, 0);
});
