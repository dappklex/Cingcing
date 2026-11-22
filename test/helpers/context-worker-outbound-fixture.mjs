import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import * as context from "../../src/context-process.mjs";
import { MANAGED_OUTBOUND_CHANNEL } from "../../src/managed-outbound-protocol.mjs";
import { MANAGED_ROUTE_CHANNEL } from "../../src/context-protocol.mjs";
import { workerInteractiveFixture } from "./context-worker-interactive-fixture.mjs";

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

export async function outboundFixture(t, { maxResult = false, preload } = {}) {
  if (maxResult || preload) {
    const fork = childProcess.fork;
    const testModule =
      preload ??
      fileURLToPath(
        new URL("../fixtures/context-outbound-max-result.mjs", import.meta.url),
      );
    t.mock.method(childProcess, "fork", (path, args, options) =>
      fork(path, args, { ...options, execArgv: ["--import", testModule] }),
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
