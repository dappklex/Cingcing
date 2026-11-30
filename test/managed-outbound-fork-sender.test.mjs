import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deferred } from "./fixtures/credential-boundary.mjs";
import { senderFixture } from "./helpers/managed-outbound-fork-sender-fixture.mjs";
import { createForkManagedOutboundSender } from "../src/managed-outbound-fork-sender.mjs";
import { bindContextManagedOutboundSender } from "../src/context-process.mjs";
import { OUTBOUND_LIMITS } from "../src/managed-outbound-protocol.mjs";

test(
  "native request remains owned through both normal fork closes and records one late exact receipt",
  { timeout: 15000 },
  async (t) => {
    const f = await senderFixture(t);
    const outcome = f.sender.send();
    await f.entered.promise;
    assert.equal(f.sender.send(), outcome);
    assert.equal(f.sdkCalls.length, 1);
    assert.deepEqual(f.sdkCalls[0].params, { receive_id_type: "chat_id" });
    const { receive_id, uuid } = f.sdkCalls[0].data;
    assert.equal(receive_id, "chat");
    const joining = f.sender.close();
    await assert.rejects(f.service.close());
    await assert.rejects(f.service.control("close"));
    assert.equal(
      f.requests.some((r) => r.action === "close"),
      false,
    );
    await f.retire();
    f.sdkResult.resolve({
      code: 0,
      data: { message_id: "exact-late-receipt" },
    });
    assert.deepEqual(await outcome, { status: "sent", outboxId: uuid });
    await joining;
    await f.service.close();
    assert.equal(f.sdkCalls.length, 1);
    assert.equal(f.requests.filter((r) => r.action === "begin").length, 1);
    assert.equal(f.requests.filter((r) => r.action === "complete").length, 1);
    assert.equal(f.requests.filter((r) => r.action === "close").length, 1);
  },
);

test(
  "lease release from the final active Owner callback prevents the actual SDK call",
  {
    timeout: 15000,
  },
  async (t) => {
    let released = false;
    const f = await senderFixture(t, {
      beforeDispatch({ f, credentials, lease }) {
        f.setVerify(() => {
          if (released) return;
          released = true;
          credentials.release(lease);
        });
      },
    });
    f.sdkResult.resolve({ code: 0, data: { message_id: "must-not-send" } });
    const outcome = await f.sender.send();
    await f.sender.close();
    assert.equal(released, true);
    assert.equal(f.sdkCalls.length, 0);
    assert.equal(outcome.status, "not_sent");
  },
);

test(
  "known public REST timeout keeps native work owned until the actual late receipt",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = await senderFixture(t);
    f.beforePost(({ action }) => {
      if (action === "begin") t.mock.timers.enable({ apis: ["setTimeout"] });
    });
    const outcome = f.sender.send();
    await f.entered.promise;
    t.mock.timers.tick(20001);
    t.mock.timers.reset();
    assert.equal((await outcome).status, "uncertain");
    assert.equal((await f.sender.retryPersistence()).status, "uncertain");
    const closing = f.sender.close();
    await assert.rejects(f.service.close(), {
      code: "sender_cleanup_unconfirmed",
    });
    await assert.rejects(f.service.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    assert.equal(f.requests.filter((r) => r.action === "close").length, 0);
    const held = f.hold("complete");
    f.sdkResult.resolve({
      code: 0,
      data: { message_id: "late-after-public-timeout" },
    });
    const receipt = await held;
    assert.equal(receipt.result.externalMessageId, "late-after-public-timeout");
    await assert.rejects(f.service.close(), {
      code: "sender_cleanup_unconfirmed",
    });
    f.release(receipt.nonce);
    await closing;
    await f.service.control("close");
    assert.equal(f.sdkCalls.length, 1);
    assert.equal(f.requests.filter((r) => r.action === "uncertain").length, 1);
    assert.equal(f.requests.filter((r) => r.action === "complete").length, 1);
  },
);

test(
  "original receipt ACK loss reconciles the exact original and admits no duplicate SDK or caller receipt",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = await senderFixture(t);
    assert.throws(() => f.sender.send({ externalMessageId: "forged" }), {
      code: "invalid_arguments",
    });
    await assert.rejects(
      f.sender.retryPersistence({ externalMessageId: "forged" }),
      { code: "invalid_arguments" },
    );
    assert.throws(() => f.bridge.prepare());
    assert.throws(() =>
      bindContextManagedOutboundSender({
        service: f.service,
        source: f.source,
        bridge: f.bridge,
        sender: { ...f.sender },
      }),
    );
    assert.throws(() =>
      createForkManagedOutboundSender({
        owner: f.owner,
        domain: f.domain,
        service: f.service,
        source: f.source,
        assembly: f.assembly,
      }),
    );
    f.beforePost(({ action }) => {
      if (action === "begin") t.mock.timers.enable({ apis: ["setTimeout"] });
    });
    const outcome = f.sender.send();
    await f.entered.promise;
    assert.throws(() => f.bridge.complete({ externalMessageId: "foreign" }));
    const holding = f.hold("complete");
    f.sdkResult.resolve({
      code: 0,
      data: { message_id: "receipt-awaiting-ack" },
    });
    const held = await holding;
    t.mock.timers.tick(OUTBOUND_LIMITS.decisionMs + 1);
    t.mock.timers.reset();
    assert.equal((await outcome).status, "durability_unknown");
    await assert.rejects(f.sender.close(), { code: "durability_unknown" });
    await assert.rejects(f.service.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    const retry = f.sender.retryPersistence();
    assert.equal(f.sender.retryPersistence(), retry);
    assert.equal((await retry).status, "sent");
    const sentLookup = f.requests.find((r) => r.action === "lookup");
    assert.equal(sentLookup.input.operationNonce, held.nonce);
    f.release(held.nonce);
    await f.sender.close();
    await f.service.close();
    assert.equal(f.sdkCalls.length, 1);
    assert.equal(f.requests.filter((r) => r.action === "complete").length, 1);
    assert.equal(f.requests.filter((r) => r.action === "lookup").length, 1);
  },
);

test(
  "lost original begin stays no-dispatch even after its canonical intent is reconciled",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = await senderFixture(t);
    const holding = f.hold("begin");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const outcome = f.sender.send();
    const held = await holding;
    t.mock.timers.tick(OUTBOUND_LIMITS.decisionMs + 1);
    t.mock.timers.reset();
    assert.equal((await outcome).status, "durability_unknown");
    assert.equal(f.sdkCalls.length, 0);
    await assert.rejects(f.service.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    const recovery = f.sender.retryPersistence();
    await recovery;
    assert.equal(
      f.requests.find((r) => r.action === "lookup").input.operationNonce,
      held.nonce,
    );
    f.release(held.nonce);
    await f.sender.close();
    await f.service.control("close");
    assert.equal(f.sdkCalls.length, 0);
    assert.equal(f.requests.filter((r) => r.action === "begin").length, 1);
    assert.equal(f.requests.filter((r) => r.action === "uncertain").length, 1);
  },
);

test(
  "retiring after durable begin and before credential admission prevents SDK entry",
  {
    timeout: 15000,
  },
  async (t) => {
    const handoff = deferred(),
      resume = deferred();
    const f = await senderFixture(t, {
      admissionBarrier() {
        handoff.resolve();
        return resume.promise;
      },
    });
    const outcome = f.sender.send();
    await handoff.promise;
    assert.equal(f.requests.filter((r) => r.action === "begin").length, 1);
    assert.equal(f.sdkCalls.length, 0);
    await f.retire();
    resume.resolve();
    assert.equal((await outcome).status, "not_sent");
    await f.sender.close();
    assert.equal(f.sdkCalls.length, 0);
    assert.equal(f.requests.filter((r) => r.action === "uncertain").length, 1);
  },
);

test(
  "a caught reentrant send at the last assertion cannot enter the captured SDK call",
  {
    timeout: 15000,
  },
  async (t) => {
    let sender;
    const f = await senderFixture(t, {
      afterPassive() {
        assert.throws(() => sender.send(), { code: "source_changed" });
      },
    });
    sender = f.sender;
    const outcome = await sender.send();
    assert.equal(outcome.status, "not_sent");
    await sender.close();
    assert.equal(f.sdkCalls.length, 0);
  },
);

test(
  "a fulfilled native value without a valid receipt preserves uncertainty without resending",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = await senderFixture(t);
    const outcome = f.sender.send();
    await f.entered.promise;
    f.sdkResult.resolve({ code: 0, data: { message_id: "\ninvalid-receipt" } });
    assert.equal((await outcome).status, "uncertain");
    assert.equal((await f.sender.retryPersistence()).status, "uncertain");
    await f.sender.close();
    assert.equal(f.sdkCalls.length, 1);
    assert.equal(f.requests.filter((r) => r.action === "complete").length, 0);
  },
);

for (const [scenario, expected] of [
  ["fork_loss", "durability_unknown"],
  ["receipt_write", "durability_unknown"],
  ["thenable", "source_unknown"],
  ["unobservable", "source_unknown"],
  ["thrown", "source_unknown"],
]) {
  test(
    `owned ${scenario} refuses cleanup and never retries the SDK`,
    { timeout: 20000 },
    async (t) => {
      const base = await mkdtemp(join(tmpdir(), "cingcing-fork-sender-test-"));
      t.after(() => rm(base, { recursive: true, force: true }));
      const executable = fileURLToPath(
        new URL(
          "./fixtures/managed-outbound-fork-sender-failure.mjs",
          import.meta.url,
        ),
      );
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [executable, scenario],
        {
          timeout: 15000,
          maxBuffer: 16384,
          env: {
            PATH: dirname(process.execPath) + ":/usr/bin:/bin",
            TMPDIR: base,
          },
        },
      );
      assert.deepEqual(JSON.parse(stdout), { status: expected, sdkCalls: 1 });
    },
  );
}

test(
  "an admission resumed after the REST deadline cannot enter an SDK request",
  {
    timeout: 15000,
  },
  async (t) => {
    const held = deferred(),
      release = deferred(),
      admissionDone = deferred();
    const f = await senderFixture(t, {
      admissionBarrier() {
        held.resolve();
        return release.promise;
      },
      afterAdmission: admissionDone.resolve,
    });
    f.beforePost(({ action }) => {
      if (action === "begin") t.mock.timers.enable({ apis: ["setTimeout"] });
    });
    const outcome = f.sender.send();
    await held.promise;
    t.mock.timers.tick(20001);
    t.mock.timers.reset();
    assert.equal((await outcome).status, "uncertain");
    assert.equal(f.sdkCalls.length, 0);
    release.resolve();
    await admissionDone.promise;
    assert.equal((await f.sender.retryPersistence()).status, "not_sent");
    await f.sender.close();
    assert.equal(f.sdkCalls.length, 0);
    assert.equal(f.requests.filter((r) => r.action === "uncertain").length, 1);
  },
);
