// Deliberately irrecoverable sources are isolated in their own test process.
// Exiting this fixture is teardown, never proof of a successful Owner close.
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";
import { acquirePluginOwner } from "../../src/plugin-owner.mjs";
import { senderFixture } from "../helpers/managed-outbound-fork-sender-fixture.mjs";
import { deferred } from "./credential-boundary.mjs";

const scenario = process.argv[2];
const allowed = [
  "fork_loss",
  "receipt_write",
  "thenable",
  "unobservable",
  "thrown",
];
assert.ok(allowed.includes(scenario));
const original = deferred();
original.promise.catch(() => {});
let thenCalls = 0;
const options = {};
if (scenario === "receipt_write") {
  options.preload = fileURLToPath(
    new URL("./context-outbound-receipt-fault.mjs", import.meta.url),
  );
} else if (scenario === "thenable") {
  options.sdkInvoke = () => ({
    then() {
      thenCalls++;
    },
  });
} else if (scenario === "unobservable") {
  options.sdkInvoke = () => original.promise;
  original.resolve({ code: 0, data: { message_id: "unobservable-native" } });
  Object.defineProperty(original.promise, "constructor", {
    get() {
      throw Error("synthetic poison");
    },
  });
} else if (scenario === "thrown") {
  options.sdkInvoke = () => {
    throw original.promise;
  };
  original.reject(Error("synthetic owned rejection"));
}

let f;
let stage = "setup";
const deadline = setTimeout(() => {
  process.stderr.write(
    "Synthetic fixture timed out at " +
      stage +
      " exit=" +
      f?.child.exitCode +
      " signal=" +
      f?.child.signalCode +
      "\n",
  );
  process.exit(1);
}, 10000);
try {
  f = await senderFixture(
    {
      mock,
      after() {},
      diagnostic(message) {
        process.stderr.write(message + "\n");
      },
    },
    options,
  );
  const outcome = f.sender.send();
  stage = "SDK entry";
  await Promise.race([
    f.entered.promise,
    outcome.then((result) => {
      throw Error("Before SDK entry: " + result.status);
    }),
  ]);
  let closed = null;
  if (scenario === "fork_loss") {
    closed = once(f.child, "exit");
    stage = "fork disconnect";
    f.child.disconnect(); // This fixture owns the exact fork.
    await closed;
    await assert.rejects(f.service.close(), {
      code: "sender_cleanup_unconfirmed",
    });
  }
  if (scenario === "fork_loss" || scenario === "receipt_write")
    f.sdkResult.resolve({
      code: 0,
      data: { message_id: "actual-native-receipt" },
    });
  const expected =
    scenario === "fork_loss" || scenario === "receipt_write"
      ? "durability_unknown"
      : "source_unknown";
  stage = "sender outcome";
  assert.equal((await outcome).status, expected);
  await assert.rejects(f.sender.close(), { code: expected });
  await assert.rejects(f.service.close(), {
    code: "sender_cleanup_unconfirmed",
  });
  await assert.rejects(f.service.control("close"), {
    code: "sender_cleanup_unconfirmed",
  });
  stage = "owner retention";
  const ownClose = f.owner.close();
  void ownClose.catch(() => {});
  const shutdown = {
    stopAdmission() {},
    async drainOwnedWork() {},
    async stopWsAndConfirm() {},
    async persistFinalFacts() {},
    async sealAndDrain() {},
    assertReleaseReady() {},
  };
  await assert.rejects(
    acquirePluginOwner({
      domain: f.domain,
      qualification: f.qualification,
      shutdown,
    }),
    { code: "owner_busy" },
  );
  if (scenario === "receipt_write") {
    stage = "exact lookup";
    assert.equal(
      (await f.sender.retryPersistence()).status,
      "durability_unknown",
    );
    assert.equal(f.requests.filter((r) => r.action === "lookup").length, 1);
  }
  assert.equal(f.sdkCalls.length, 1);
  assert.equal(f.requests.filter((r) => r.action === "begin").length, 1);
  assert.equal(f.requests.filter((r) => r.action === "close").length, 0);
  assert.equal(
    f.requests.filter((r) => r.action === "complete").length,
    scenario === "receipt_write" ? 1 : 0,
  );
  assert.equal(thenCalls, 0);
  if (!closed) {
    stage = "peer cleanup";
    closed = once(f.child, "exit");
    f.child.disconnect();
    await closed;
  }
  process.stdout.write(
    JSON.stringify({ status: expected, sdkCalls: 1 }, null, 0),
  );
  process.exitCode = 0;
} catch (error) {
  process.stderr.write((error.stack ?? String(error)) + "\n");
  process.exitCode = 1;
} finally {
  if (f?.child.connected) {
    const closed = once(f.child, "exit");
    f.child.disconnect();
    await closed;
  }
  clearTimeout(deadline);
  // The Owner pin is intentionally unresolved and the listener must remain held
  // until this exact test process exits.
  process.exit(process.exitCode ?? 1);
}
