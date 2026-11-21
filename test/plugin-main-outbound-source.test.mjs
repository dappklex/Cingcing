import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { claimIsolatedFeishuRestSource } from "../src/feishu-isolated.mjs";
import {
  claimAtomicManagedComposition,
  createIsolatedFeishuAdapter,
} from "../src/main.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import { claimRuntimeManagedRoute } from "../src/runtime.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { until } from "./fixtures/isolated-feishu-adapter.mjs";
import { profileRecord } from "./helpers/managed-pilot-fixture.mjs";

const unavailable = { code: "managed_outbound_source_unavailable" };
const chatId = "FIXTURE-GROUP";
const raw = (chat = chatId) => ({
  event_id: "fixture-event",
  sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
  message: {
    chat_id: chat,
    chat_type: "group",
    message_id: "fixture-message",
    message_type: "text",
    mentions: [{ id: { open_id: "FAKE-BOT" } }],
    content: '{"text":"fixture inbound"}',
  },
});

async function setup(t) {
  let onSdkRead = () => {};
  const sdkCalls = [],
    gates = [],
    callbacks = [],
    adapters = [];
  const f = await fixture(t);
  f.config.connectionFactory = (config) => {
    callbacks.push(config.callbacks);
    const gate = new Int32Array(new SharedArrayBuffer(64));
    gates.push(gate);
    const pair = createIsolatedFeishuAdapter({
      ...config,
      sdk: {
        AppType: { SelfBuild: 0 },
        Client: class {
          request() {
            return Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
          }
          im = {
            message: {
              get create() {
                onSdkRead();
                return (input) => {
                  sdkCalls.push(input);
                  return Promise.resolve({
                    code: 0,
                    data: { message_id: "FAKE-RECEIPT" },
                  });
                };
              },
            },
          };
        },
      },
      workerFactory(_entry, opts) {
        return new Worker(
          new URL("./fixtures/isolated-feishu-adapter.mjs", import.meta.url),
          {
            ...opts,
            workerData: { scenario: "normal", gate: gate.buffer, raw: raw() },
          },
        );
      },
    });
    adapters.push({ connection: pair.connection, use: config.use });
    return pair;
  };
  const seed = await f.seed();
  await seed.transact((state) =>
    state.projects[0].allowedChatIds.push(chatId, "OTHER-SYNTHETIC-GROUP"),
  );
  const live = await f.start().ready;
  await live.recovery;
  await f.handlers.get("context-service")({
    nodeExecutable: process.execPath,
    projectIds: ["p"],
  });
  const { runtime, store } = live;
  const service = runtime.contextJournal.service;
  const scope = {
    projectId: "p",
    channelId: "group:" + chatId,
    agentId: "owner",
  };
  await service.control("registerAgent", { projectId: "p", agentId: "owner" });
  await service.control("registerChannel", {
    projectId: "p",
    channelId: scope.channelId,
    mainAgentId: "owner",
    kind: "group",
  });
  const approval = {
    approvalId: "fixture-approval",
    approvalRevision: 1,
    status: "approved",
    decisionRef: "synthetic-fixture-record",
    scope,
    sourceAudience: { externalChatId: chatId, chatType: "group" },
    actorId: "FAKE-OWNER",
    endpoint: {
      endpointId: "fixture-endpoint",
      appId: "FAKE-APP",
      ownerId: "FAKE-OWNER",
      brand: "feishu",
    },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: await realpath(join(f.base, "workspace")),
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract-v1",
    costApprovalId: "cost-local-ref",
    maximumExplicitSubmissions: 2,
  };
  const composition = claimAtomicManagedComposition({
    runtime,
    store,
    service,
  });
  const attachment = await composition.attachAuthority({
    profiles: createManagedPilotProfiles({ records: [profileRecord()] }),
    approvedRecords: [approval],
    approvalId: approval.approvalId,
    authorizationVersion: 1,
  });
  const route = composition.claimRoute(attachment);
  let proof;
  const runtimeRoute = claimRuntimeManagedRoute({
    runtime,
    consume(original) {
      proof = original;
      return { status: "received" };
    },
  });
  runtimeRoute.fence(route.claim.binding);
  const observe = async (chat) => {
    proof = undefined;
    if (chat === undefined) {
      const gate = gates.at(-1);
      const expected = Atomics.add(gate, 0, 1) + 1;
      Atomics.notify(gate, 0);
      await until(
        () => Atomics.load(gate, 4) === expected,
        "original WS acknowledgment",
      );
    } else {
      await callbacks
        .at(-1)
        .onMessage(parseFeishuInbound(raw(chat), "FAKE-BOT"));
    }
    assert(proof, "the original registered Runtime callback must mint a proof");
    return proof;
  };
  const original = await observe();
  return {
    f,
    live,
    route,
    attachment,
    original,
    observe,
    sdkCalls,
    composition,
    adapters,
    setSdkRead(fn) {
      onSdkRead = fn;
    },
  };
}

function bind(source, beforeInvoke = () => {}) {
  return source.bind({
    async ownRequest(invoke) {
      await source.prepare(source.target);
      beforeInvoke();
      source.assertCurrent(source.target);
      source.assertDispatchCurrent(source.target);
      return invoke();
    },
  });
}

function send(sender, source, target = source.target) {
  return sender.sendText({
    target,
    text: "fixture reply",
    uuid: "fixture-uuid",
  });
}

test("an original Main group captures only its immutable target and actual REST send", async (t) => {
  const { route, original, observe, sdkCalls } = await setup(t);
  const source = route.claimOutboundSource({ proof: original });
  assert(Object.isFrozen(source.target));
  assert.equal(source.target.externalChatId, chatId);
  assert.doesNotMatch(JSON.stringify(source), /FAKE-APP-SECRET|state\.json/);
  for (const proof of [{ ...original }, new Proxy(original, {})]) {
    assert.throws(() => route.claimOutboundSource({ proof }), unavailable);
  }
  const wrongProof = await observe("OTHER-SYNTHETIC-GROUP");
  assert.throws(
    () => route.claimOutboundSource({ proof: wrongProof }),
    unavailable,
  );
  for (const substitute of [{ ...source }, new Proxy(source, {})]) {
    assert.throws(() => bind(substitute), unavailable);
  }
  const sender = bind(source);
  assert.deepEqual(Object.keys(sender), ["sendText"]);
  for (const substitute of [{ ...sender }, new Proxy(sender, {})]) {
    await assert.rejects(async () => send(substitute, source), unavailable);
  }
  for (const target of [
    { ...source.target },
    { ...source.target, externalChatId: "OTHER-SYNTHETIC-GROUP" },
    new Proxy(source.target, {}),
  ]) {
    await assert.rejects(async () => send(sender, source, target), unavailable);
  }
  assert.equal(sdkCalls.length, 0);
  assert.deepEqual(await send(sender, source), { messageId: "FAKE-RECEIPT" });
  assert.equal(sdkCalls.length, 1);
  assert.equal(sdkCalls[0].data.receive_id, chatId);
  assert.equal(sdkCalls[0].data.uuid, "fixture-uuid");
});

test("an adapter capture requires its exact connection and use, and carries no Main dispatch on its own", async (t) => {
  const { adapters, sdkCalls } = await setup(t);
  const { connection, use } = adapters[0];
  const capture = { connection, use, request: use.request, receiveId: chatId };
  for (const substitute of [
    { connection: { ...connection } },
    { connection: new Proxy(connection, {}) },
    { use: { ...use } },
    { request: () => {} },
  ]) {
    assert.throws(
      () => claimIsolatedFeishuRestSource({ ...capture, ...substitute }),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
  }
  const source = claimIsolatedFeishuRestSource(capture);
  await assert.rejects(source.sendText("fixture reply", "fixture-uuid"));
  assert.equal(sdkCalls.length, 0);
});

for (const action of [
  "replacement",
  "same-value credential rotation",
  "generation ABA",
  "attachment retirement",
  "service close",
  "Main close",
]) {
  test(`an already-issued Main source refuses after ${action}`, async (t) => {
    const {
      f,
      live,
      route,
      attachment,
      original,
      observe,
      sdkCalls,
      composition,
    } = await setup(t);
    const source = route.claimOutboundSource({ proof: original });
    const sender = bind(source);
    if (action === "replacement") {
      await live.runtime.connect("p");
      const next = await observe();
      assert.throws(
        () => route.claimOutboundSource({ proof: next }),
        unavailable,
      );
    }
    if (action === "same-value credential rotation")
      await live.runtime.secrets.set("app:p", "FAKE-APP-SECRET");
    if (action === "generation ABA") {
      const generation =
        live.store.snapshot().projects[0].componentHealth.transport.generation;
      for (const value of [generation + 1, generation]) {
        await composition.transact((state) => {
          state.projects[0].componentHealth.transport.generation = value;
        });
      }
      assert.equal(
        live.store.snapshot().projects[0].componentHealth.transport.generation,
        generation,
      );
    }
    if (action === "attachment retirement")
      await attachment.relay.retire({
        attachment: attachment.attachment,
        reason: "closed",
      });
    if (action === "service close")
      await live.runtime.contextJournal.service.close();
    if (action === "Main close") await f.handle.close();
    assert.throws(
      () => source.assertDispatchCurrent(source.target),
      unavailable,
    );
    await assert.rejects(async () => send(sender, source), unavailable);
    assert.equal(sdkCalls.length, 0);
  });
}

test("SDK method-lookup reentry fences the exact invocation before SDK dispatch", async (t) => {
  const { f, route, original, setSdkRead, sdkCalls } = await setup(t);
  const source = route.claimOutboundSource({ proof: original });
  const sender = bind(source);
  let closing;
  setSdkRead(() => {
    closing = f.handle.close();
  });
  await assert.rejects(async () => send(sender, source));
  await closing;
  assert.equal(sdkCalls.length, 0);
});

test("the captured invocation refuses unprepared work and is single use after successful dispatch", async (t) => {
  const { route, original, sdkCalls } = await setup(t);
  const source = route.claimOutboundSource({ proof: original });
  let refused = false;
  const missingPreparation = source.bind({
    async ownRequest(invoke, assertPredispatchRefusal) {
      assert.throws(invoke, unavailable);
      assertPredispatchRefusal();
      refused = true;
      throw new Error("fixture refused");
    },
  });
  await assert.rejects(async () => send(missingPreparation, source));
  assert.equal(refused, true);
  assert.equal(sdkCalls.length, 0);

  const sender = source.bind({
    async ownRequest(invoke, assertPredispatchRefusal) {
      await source.prepare(source.target);
      source.assertCurrent(source.target);
      const result = invoke();
      assert.throws(invoke, unavailable);
      assert.throws(assertPredispatchRefusal);
      return result;
    },
  });
  assert.deepEqual(await send(sender, source), { messageId: "FAKE-RECEIPT" });
  assert.equal(sdkCalls.length, 1);
});

test("credential rotation after the callback-bearing checks cannot reach the SDK", async (t) => {
  const { live, route, original, sdkCalls } = await setup(t);
  const source = route.claimOutboundSource({ proof: original });
  let refused = false;
  const sender = source.bind({
    async ownRequest(invoke, assertPredispatchRefusal) {
      await source.prepare(source.target);
      source.assertCurrent(source.target);
      const rotation = live.runtime.secrets.set("app:p", "FAKE-APP-SECRET");
      assert.throws(invoke, unavailable);
      assertPredispatchRefusal();
      refused = true;
      await rotation;
      throw new Error("fixture refused");
    },
  });
  await assert.rejects(async () => send(sender, source));
  assert.equal(refused, true);
  assert.equal(sdkCalls.length, 0);
});
