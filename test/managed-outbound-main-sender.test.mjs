import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createForkManagedOutboundSender } from "../src/managed-outbound-fork-sender.mjs";
import { deferred } from "./fixtures/plugin-atomic-fixture.mjs";
import {
  mainForkSenderFixture,
  chatId,
} from "./helpers/main-fork-sender-fixture.mjs";

const options = { timeout: 20000 };
const input = ({ f, owner, service, source, mainSource }) => ({
  owner,
  domain: f.domain,
  service,
  source,
  mainSource,
});
function make(f) {
  const sender = createForkManagedOutboundSender(input(f));
  f.register(sender);
  return sender;
}
const posts = (f, action) =>
  f.requests.filter((r) => r.action === action).length;

function pauseCredentialRead(t, f) {
  const pending = deferred();
  const resume = deferred();
  const open = fs.open;
  let armed = false;
  const file = join(f.f.domain.namespaceRoot, "credential-intents.json");
  const patch = t.mock.method(fs, "open", async (path, ...rest) => {
    if (armed && path === file) {
      armed = false;
      pending.resolve();
      await resume.promise;
    }
    return open(path, ...rest);
  });
  return {
    pending: pending.promise,
    resume: resume.resolve,
    arm() {
      armed = true;
    },
    restore() {
      resume.resolve();
      patch.mock.restore();
    },
  };
}

test(
  "the genuine Main source sends through the single installed REST receiver and persists the exact late receipt",
  options,
  async (t) => {
    const f = await mainForkSenderFixture(t);
    const sender = make(f);
    const outcome = sender.send();
    await f.entered.promise;
    assert.equal(sender.send(), outcome);
    assert.equal(f.clients.length, 1);
    const { receiver, input: payload } = f.sdkCalls[0];
    assert.equal(receiver, f.clients[0].im.message);
    assert.deepEqual(payload.params, { receive_id_type: "chat_id" });
    assert.equal(payload.data.receive_id, chatId);
    assert.equal(payload.data.uuid, f.outbox.id);
    assert.equal(JSON.parse(payload.data.content).text, f.outbox.text);
    const closing = sender.close();
    await assert.rejects(f.service.close(), {
      code: "sender_cleanup_unconfirmed",
    });
    await assert.rejects(f.service.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    await f.attached.relay.retire({
      attachment: f.attached.attachment,
      reason: "closed",
    });
    f.sdkResult.resolve({
      code: 0,
      data: { message_id: "exact-main-receipt" },
    });
    assert.deepEqual(await outcome, { status: "sent", outboxId: f.outbox.id });
    await closing;
    const receipt = f.replies.find((r) => r.action === "complete");
    assert.equal(receipt.result.externalMessageId, "exact-main-receipt");
    assert.equal(posts(f, "begin"), 1);
    assert.equal(posts(f, "complete"), 1);
    assert.equal(f.sdkCalls.length, 1);
  },
);

test(
  "unbranded and copied Main handles refuse and a mismatched full child target cannot post begin",
  options,
  async (t) => {
    const f = await mainForkSenderFixture(t);
    const unbranded = f.route.claimOutboundSource({ proof: f.original });
    for (const mainSource of [
      unbranded,
      { ...f.mainSource },
      new Proxy(f.mainSource, {}),
    ])
      assert.throws(
        () => createForkManagedOutboundSender({ ...input(f), mainSource }),
        {
          code: "source_unqualified",
        },
      );
    const sender = make(f);
    f.setReplyMutation((packet) => {
      if (packet.action !== "prepare" || packet.result?.state !== "prepared")
        return packet;
      const target = {
        ...packet.result.target,
        conversationId: "foreign-fixture-conversation",
      };
      return {
        ...packet,
        result: {
          ...packet.result,
          target,
          targetDigest: createHash("sha256")
            .update(JSON.stringify(target))
            .digest("hex"),
        },
      };
    });
    assert.equal((await sender.send()).status, "not_sent");
    await sender.close();
    assert.equal(posts(f, "prepare"), 1);
    assert.equal(posts(f, "begin"), 0);
    assert.equal(f.sdkCalls.length, 0);
  },
);

test(
  "same-value Main credential rotation during original ownRequest preparation prevents SDK dispatch",
  options,
  async (t) => {
    const f = await mainForkSenderFixture(t);
    const sender = make(f);
    const read = pauseCredentialRead(t, f);
    f.setSdkRead(read.arm);
    const outcome = sender.send();
    try {
      await read.pending;
      const rotation = f.live.runtime.secrets.set("app:p", "FAKE-APP-SECRET");
      read.resume();
      assert.equal((await outcome).status, "not_sent");
      await rotation;
    } finally {
      read.restore();
    }
    await sender.close();
    assert.equal(posts(f, "begin"), 1);
    assert.equal(posts(f, "complete"), 0);
    assert.equal(f.sdkCalls.length, 0);
  },
);

for (const boundary of ["Runtime generation ABA", "relay retirement"]) {
  test(
    `Main ${boundary} while begin reply is held admits no prior SDK work`,
    options,
    async (t) => {
      const f = await mainForkSenderFixture(t);
      const sender = make(f);
      const waiting = f.hold("begin");
      const outcome = sender.send();
      const original = await waiting;
      if (boundary === "Runtime generation ABA") {
        const generation =
          f.live.store.snapshot().projects[0].componentHealth.transport
            .generation;
        for (const value of [generation + 1, generation]) {
          await f.composition.transact((state) => {
            state.projects[0].componentHealth.transport.generation = value;
          });
        }
      } else {
        await f.attached.relay.retire({
          attachment: f.attached.attachment,
          reason: "closed",
        });
      }
      f.release(original.nonce);
      assert.equal((await outcome).status, "not_sent");
      await sender.close();
      assert.equal(posts(f, "begin"), 1);
      assert.equal(posts(f, "complete"), 0);
      assert.equal(f.sdkCalls.length, 0);
    },
  );
}

test(
  "a caught reentrant consumer call inside the exact Main request guard allows zero SDK calls",
  options,
  async (t) => {
    const f = await mainForkSenderFixture(t);
    const sender = make(f);
    let reentered = 0;
    let refusal;
    f.setSdkRead(() => {
      f.setCheck(() => {
        f.setCheck(() => {});
        reentered++;
        try {
          sender.send();
        } catch (error) {
          refusal = error.code;
        }
      });
    });
    f.sdkResult.resolve({ code: 0, data: { message_id: "unexpected-send" } });
    assert.equal((await sender.send()).status, "not_sent");
    await sender.close();
    assert.equal(reentered, 1);
    assert.equal(refusal, "source_changed");
    assert.equal(posts(f, "begin"), 1);
    assert.equal(f.sdkCalls.length, 0);
  },
);

test(
  "expired REST admission uses the genuine Main wrapper refusal proof and releases no SDK effect",
  options,
  async (t) => {
    const f = await mainForkSenderFixture(t);
    const sender = make(f);
    const read = pauseCredentialRead(t, f);
    const finalCheck = deferred();
    f.setSdkRead(() => {
      read.arm();
      t.mock.timers.enable({ apis: ["setTimeout"] });
    });
    const outcome = sender.send();
    try {
      await read.pending;
      t.mock.timers.tick(20001);
      t.mock.timers.reset();
      assert.equal((await outcome).status, "uncertain");
      await assert.rejects(f.service.close(), {
        code: "sender_cleanup_unconfirmed",
      });
      f.setCheck(finalCheck.resolve);
      read.resume();
      await finalCheck.promise;
      await sender.close();
      assert.deepEqual(await sender.retryPersistence(), { status: "not_sent" });
      assert.equal(posts(f, "complete"), 0);
      assert.equal(f.sdkCalls.length, 0);
    } finally {
      read.restore();
    }
  },
);
