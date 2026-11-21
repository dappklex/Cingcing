import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  claimContextInteractiveAuthService,
  claimContextManagedOutboundBridge,
  claimContextManagedOutboundSource,
  claimContextManagedRouteService,
  startContextProcess,
} from "../src/context-process.mjs";
import {
  MANAGED_OUTBOUND_READY_CHANNEL,
  MANAGED_ROUTE_CHANNEL,
} from "../src/context-protocol.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { claimIsolatedFeishuRestSource } from "../src/feishu-isolated.mjs";
import {
  claimAtomicManagedComposition,
  createIsolatedFeishuAdapter,
} from "../src/main.mjs";
import * as main from "../src/main.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import {
  createManagedInteractiveAuthSource,
  claimManagedInteractiveAuthSource,
} from "../src/managed-interactive-auth-source.mjs";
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

async function setup(t, { forkFixture = false, readyFixture = false } = {}) {
  let onSdkRead = () => {};
  const sdkCalls = [],
    gates = [],
    callbacks = [],
    adapters = [];
  const f = await fixture(t);
  let owner;
  const issue = f.config.issueBootstrapProof;
  f.config.issueBootstrapProof = (original) => {
    owner = original;
    return issue(original);
  };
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
  let rawService, holdAction, held;
  const live = await f.start(
    forkFixture || readyFixture
      ? {
          async contextFactory(args) {
            const fork = childProcess.fork;
            const mock = t.mock.method(
              childProcess,
              "fork",
              (path, argv, opts) => {
                const child = fork(
                  readyFixture
                    ? path
                    : fileURLToPath(
                        new URL(
                          "./fixtures/managed-authority-child.mjs",
                          import.meta.url,
                        ),
                      ),
                  argv,
                  opts,
                );
                const emit = child.emit;
                child.emit = function (name, ...values) {
                  const [packet] = values;
                  if (
                    name === "message" &&
                    ((packet?.channel === MANAGED_ROUTE_CHANNEL &&
                      packet.action === holdAction) ||
                      (packet?.channel === MANAGED_OUTBOUND_READY_CHANNEL &&
                        holdAction === "ready"))
                  ) {
                    holdAction = undefined;
                    held = () => Reflect.apply(emit, this, [name, ...values]);
                    return true;
                  }
                  return Reflect.apply(emit, this, [name, ...values]);
                };
                return child;
              },
            );
            syncBuiltinESMExports();
            try {
              rawService = await startContextProcess({
                ...args,
                databasePath: join(f.base, "proof.sqlite"),
              });
              return rawService;
            } finally {
              mock.mock.restore();
              syncBuiltinESMExports();
            }
          },
        }
      : {},
  ).ready;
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
  const executable = fileURLToPath(
    new URL("./fixtures/codex-interactive-app-server.mjs", import.meta.url),
  );
  const profile = readyFixture
    ? profileRecord({
        executableIdentity: {
          realpath: executable,
          sha256: createHash("sha256")
            .update(await readFile(executable))
            .digest("hex"),
        },
      })
    : profileRecord();
  const attachment = await composition.attachAuthority({
    profiles: createManagedPilotProfiles({ records: [profile] }),
    approvedRecords: [approval],
    approvalId: approval.approvalId,
    authorizationVersion: 1,
  });
  if (readyFixture) {
    const workspace = approval.workspaceRealpath;
    await writeFile(
      join(workspace, ".interactive-mode.json"),
      JSON.stringify({ mode: "worker-normal" }),
    );
    const source = createManagedInteractiveAuthSource({
      ...attachment,
      service: rawService,
      owner,
      domain: f.domain,
      startupInputs: {
        sourceCommit: "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a",
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
      },
      accountPredicate: {
        email: "fixture@example.invalid",
        planType: "plus",
        workspaceName: "fixture-workspace",
      },
      onChallenge() {
        writeFileSync(
          join(workspace, ".interactive-user-verified"),
          "synthetic user completion",
        );
      },
    });
    const auth = claimManagedInteractiveAuthSource({
      source,
      service: rawService,
    });
    t.after(() => auth.close());
    await claimContextInteractiveAuthService(rawService).declare(source);
  }
  const routeInput = { ...attachment };
  const route = composition.claimRoute(routeInput);
  let proof, observation;
  const runtimeRoute = claimRuntimeManagedRoute({
    runtime,
    consume(original, _id, event) {
      proof = original;
      observation = event;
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
    routeInput,
    attachment,
    original,
    observe,
    sdkCalls,
    composition,
    adapters,
    rawService,
    observation: () => observation,
    hold(action) {
      holdAction = action;
    },
    waitHeld: () => until(() => held, "original fork reply"),
    release() {
      const deliver = held;
      held = undefined;
      deliver();
    },
    setSdkRead(fn) {
      onSdkRead = fn;
    },
  };
}

async function enroll(f, fork = f.route.fork, activationId = "main-source") {
  const inspected = fork.inspect({ ...f.attachment, activationId }, () => {});
  await inspected.decision;
  const enrolled = fork.enrollFresh(inspected.association);
  return {
    association: inspected.association,
    enrollment: await enrolled.decision,
  };
}

function dispatch(
  f,
  association,
  { fork = f.route.fork, check = () => {}, proof = f.original } = {},
) {
  const event = f.observation();
  const packet = fork.dispatchPilot(
    association,
    {
      sourceKey: event.messageId,
      body: event.text,
      references: [],
    },
    check,
    proof,
  );
  const source = claimContextManagedOutboundSource({
    service: f.rawService,
    routeAssociation: association,
    sourceKey: event.messageId,
  });
  return { packet, source };
}

test("Main delivers one genuine ready source and rechecks transport retirement at wake", async (t) => {
  const f = await setup(t, { readyFixture: true });
  const { association } = await enroll(f);
  f.hold("ready");
  const first = dispatch(f, association);
  await first.packet.decision;
  const input = { proof: f.original, source: first.source };
  const ready = f.route.waitOutboundReady(input);
  assert.throws(() => f.route.waitOutboundReady(input), {
    code: "activation_unconfirmed",
  });
  await f.waitHeld();
  f.release();
  const mainSource = await ready;
  assert.strictEqual(mainSource, f.route.claimOutboundSource(input));
  assert.throws(() => f.route.waitOutboundReady(input), {
    code: "activation_unconfirmed",
  });
  const bridge = claimContextManagedOutboundBridge({
    service: f.rawService,
    source: first.source,
  });
  assert.equal((await bridge.prepare().decision).state, "prepared");

  const proof = await f.observe();
  f.hold("ready");
  const second = dispatch(f, association, { proof });
  await second.packet.decision;
  const retired = f.route.waitOutboundReady({ proof, source: second.source });
  await f.waitHeld();
  await f.live.runtime.secrets.set("app:p", "FAKE-APP-SECRET");
  f.release();
  await assert.rejects(retired, unavailable);
  assert.equal(f.sdkCalls.length, 0);
});

test("Main brands the exact original fork source and independently projects the enrolled target", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const { association, enrollment } = await enroll(f);
  const { packet, source } = dispatch(f, association);
  await packet.decision;
  const assertSource = (
    mainSource,
    contextSource = source,
    service = f.rawService,
  ) =>
    main.assertMainManagedOutboundSource({
      mainSource,
      service,
      source: contextSource,
    });
  const mainSource = f.route.claimOutboundSource({ proof: f.original, source });
  const transportTarget = mainSource.target;
  const full = assertSource(mainSource);
  assert(Object.isFrozen(full));
  assert.deepEqual(full, {
    version: 1,
    projectId: "p",
    channelId: "group:" + chatId,
    agentId: "owner",
    conversationId: enrollment.conversationId,
    ownerId: "FAKE-OWNER",
    endpointId: "fixture-endpoint",
    actorId: "FAKE-OWNER",
    sourceKey: f.observation().messageId,
    authorizationVersion: 1,
    approvalId: "fixture-approval",
    approvalRevision: 1,
    appId: "FAKE-APP",
    brand: "feishu",
    externalChatId: chatId,
    chatType: "group",
    targetId: "owner",
    bindingRevision: 0,
  });
  assert.strictEqual(mainSource.target, transportTarget);
  assert.strictEqual(
    f.route.claimOutboundSource({ proof: f.original, source }),
    mainSource,
  );
  assert.equal(Object.keys(transportTarget).length, 8);
  assert.strictEqual(assertSource(mainSource), full);
  assert.throws(() => assertSource({ ...mainSource }), unavailable);
  assert.throws(() => assertSource(new Proxy(mainSource, {})), unavailable);
  assert.throws(() => assertSource(mainSource, { ...source }), unavailable);
  assert.throws(
    () => assertSource(mainSource, new Proxy(source, {})),
    unavailable,
  );
  assert.throws(
    () => assertSource(mainSource, source, { ...f.rawService }),
    unavailable,
  );
  assert.throws(
    () =>
      assertSource(mainSource, source, f.live.runtime.contextJournal.service),
    unavailable,
  );
  assert.throws(
    () => assertSource(f.route.claimOutboundSource({ proof: f.original })),
    unavailable,
  );
  assert.throws(
    () =>
      f.route.claimOutboundSource({ proof: f.original, source: { ...source } }),
    unavailable,
  );
  await assert.rejects(
    async () => send(bind(mainSource), mainSource, full),
    unavailable,
  );
  assert.equal(f.sdkCalls.length, 0);
});

test("a foreign route association and a replayed raw dispatch cannot brand an ingress", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const rawFork = claimContextManagedRouteService(f.rawService);
  const input = { ...f.attachment, activationId: "foreign-source" },
    check = () => {};
  const inspected = rawFork.inspect(input, check);
  const { association } = inspected;
  await inspected.decision;
  await rawFork.enrollFresh(association).decision;
  const { packet, source } = dispatch(f, association, { fork: rawFork });
  await packet.decision;
  assert.throws(() => f.route.fork.inspect(input, check), {
    code: "activation_unconfirmed",
  });
  assert.throws(() => dispatch(f, association), unavailable);
  assert.throws(
    () => f.route.claimOutboundSource({ proof: f.original, source }),
    unavailable,
  );
  assert.equal(f.sdkCalls.length, 0);
});

test("an equal raw dispatch on the original association cannot become the Main-registered dispatch", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const { association } = await enroll(f);
  const check = () => {};
  const rawFork = claimContextManagedRouteService(f.rawService);
  const { packet, source } = dispatch(f, association, { fork: rawFork, check });
  await packet.decision;
  assert.strictEqual(dispatch(f, association, { check }).packet, packet);
  assert.throws(
    () => f.route.claimOutboundSource({ proof: f.original, source }),
    unavailable,
  );
  assert.equal(f.sdkCalls.length, 0);
});

test("the branded target read is passive and original issuance reentry refuses", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const { association } = await enroll(f);
  let calls = 0,
    onCheck = () => {};
  const first = dispatch(f, association, {
    check() {
      calls++;
      onCheck();
    },
  });
  await first.packet.decision;
  const firstMain = f.route.claimOutboundSource({
    proof: f.original,
    source: first.source,
  });
  const before = calls;
  Object.defineProperty(f.routeInput, "relay", {
    get() {
      assert.fail("Main consulted the original mutable route argument");
    },
  });
  main.assertMainManagedOutboundSource({
    mainSource: firstMain,
    service: f.rawService,
    source: first.source,
  });
  assert.equal(calls, before);

  const nextProof = await f.observe();
  const event = f.observation();
  const second = f.route.fork.dispatchPilot(
    association,
    {
      sourceKey: event.messageId,
      body: event.text,
      references: [],
    },
    () => onCheck(),
    nextProof,
  );
  const secondSource = claimContextManagedOutboundSource({
    service: f.rawService,
    routeAssociation: association,
    sourceKey: event.messageId,
  });
  await second.decision;
  assert.throws(
    () =>
      main.assertMainManagedOutboundSource({
        mainSource: firstMain,
        service: f.rawService,
        source: secondSource,
      }),
    unavailable,
  );
  assert.throws(
    () =>
      f.route.claimOutboundSource({
        proof: f.original,
        source: secondSource,
      }),
    unavailable,
  );

  const claim = () =>
    f.route.claimOutboundSource({ proof: nextProof, source: secondSource });
  onCheck = () => assert.throws(claim, unavailable);
  assert.throws(claim, unavailable);
  onCheck = () => {};
  assert.throws(claim, unavailable);
  assert.equal(f.sdkCalls.length, 0);
});

test("a late dispatch ACK never repairs the Main source brand", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const { association } = await enroll(f);
  f.hold("dispatch");
  const { packet, source } = dispatch(f, association);
  await f.waitHeld();
  const claim = () =>
    f.route.claimOutboundSource({ proof: f.original, source });
  assert.throws(claim, unavailable);
  await assert.rejects(packet.decision, { outcome: "outcome_unknown" });
  f.release();
  assert.equal((await packet.completion).state, "admitted");
  assert.throws(claim, unavailable);
  assert.equal(f.sdkCalls.length, 0);
});

test("a late original enrollment ACK does not authorize a first dispatch", async (t) => {
  const f = await setup(t, { forkFixture: true });
  const inspected = f.route.fork.inspect(
    {
      ...f.attachment,
      activationId: "late-enroll",
    },
    () => {},
  );
  await inspected.decision;
  f.hold("enroll");
  const enrollment = f.route.fork.enrollFresh(inspected.association);
  await f.waitHeld();
  await assert.rejects(enrollment.decision, { outcome: "outcome_unknown" });
  f.release();
  assert.equal((await enrollment.completion).state, "enabled");
  assert.throws(() => dispatch(f, inspected.association), {
    code: "activation_unconfirmed",
  });
  assert.equal(f.sdkCalls.length, 0);
});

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
