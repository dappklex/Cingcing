import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  claimAtomicManagedComposition,
  createIsolatedFeishuAdapter,
} from "../../src/main.mjs";
import {
  claimContextInteractiveAuthService,
  claimContextManagedOutboundSource,
  startContextProcess,
} from "../../src/context-process.mjs";
import { createManagedPilotProfiles } from "../../src/managed-pilot-profile.mjs";
import {
  claimManagedInteractiveAuthSource,
  createManagedInteractiveAuthSource,
} from "../../src/managed-interactive-auth-source.mjs";
import { MANAGED_OUTBOUND_CHANNEL } from "../../src/managed-outbound-protocol.mjs";
import { claimRuntimeManagedRoute } from "../../src/runtime.mjs";
import { deferred, fixture } from "../fixtures/plugin-atomic-fixture.mjs";
import { until } from "../fixtures/isolated-feishu-adapter.mjs";
import { profileRecord } from "./managed-pilot-fixture.mjs";

export const chatId = "FIXTURE-ORIGINAL-GROUP";
const messageId = "fixture-managed-main-source";
const inbound = {
  event_id: "fixture-managed-original-event",
  sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
  message: {
    chat_id: chatId,
    chat_type: "group",
    message_id: messageId,
    message_type: "text",
    mentions: [{ id: { open_id: "FAKE-BOT" } }],
    content: '{"text":"controlled original source"}',
  },
};
export async function mainForkSenderFixture(t) {
  let sender,
    owner,
    rawService,
    onSdkRead = () => {},
    check = () => {};
  const sdkResult = deferred(),
    entered = deferred(),
    readyOutbox = deferred();
  const sdkCalls = [],
    clients = [],
    requests = [],
    replies = [];
  const held = new Map(),
    waitFor = new Map();
  let mutateReply;
  const f = await fixture(t, {
    async beforeCleanup() {
      sdkResult.resolve({ code: 0, data: { message_id: "test-cleanup" } });
      for (const deliver of held.values()) deliver();
      await sender?.close();
    },
  });
  const issue = f.config.issueBootstrapProof;
  f.config.issueBootstrapProof = (actualOwner) => {
    owner = actualOwner;
    return issue(actualOwner);
  };
  const wsGate = new Int32Array(new SharedArrayBuffer(64));
  f.config.connectionFactory = (config) =>
    createIsolatedFeishuAdapter({
      ...config,
      sdk: {
        AppType: { SelfBuild: 0 },
        Client: class {
          constructor() {
            const message = {
              get create() {
                onSdkRead();
                return function (input) {
                  sdkCalls.push({ receiver: this, input });
                  entered.resolve();
                  return sdkResult.promise;
                };
              },
            };
            this.im = { message };
            clients.push(this);
          }
          request() {
            return Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
          }
        },
      },
      workerFactory(_entry, opts) {
        return new Worker(
          new URL("../fixtures/isolated-feishu-adapter.mjs", import.meta.url),
          {
            ...opts,
            workerData: {
              scenario: "normal",
              gate: wsGate.buffer,
              raw: inbound,
            },
          },
        );
      },
    });
  const seed = await f.seed();
  await seed.transact((draft) => draft.projects[0].allowedChatIds.push(chatId));
  const workspace = await realpath(join(f.base, "workspace"));
  await writeFile(
    join(workspace, ".interactive-mode.json"),
    '{"mode":"worker-normal"}',
  );
  const live = await f.start({
    async contextFactory(args) {
      const originalFork = childProcess.fork;
      const mock = t.mock.method(
        childProcess,
        "fork",
        (entry, argv, options) => {
          const child = originalFork(entry, argv, {
            ...options,
            execArgv: [
              ...options.execArgv,
              "--import",
              new URL("../fixtures/context-outbound-ready.mjs", import.meta.url)
                .href,
            ],
          });
          const send = child.send.bind(child);
          child.send = (packet, ...rest) => {
            requests.push(packet);
            return send(packet, ...rest);
          };
          const emit = child.emit.bind(child);
          child.emit = (name, packet, ...rest) => {
            if (name === "message" && packet?.syntheticOutbox)
              readyOutbox.resolve(packet.syntheticOutbox);
            if (
              name === "message" &&
              packet?.channel === MANAGED_OUTBOUND_CHANNEL
            ) {
              replies.push(packet);
              if (mutateReply) packet = mutateReply(packet);
              const observer = waitFor.get(packet.action);
              if (observer) {
                waitFor.delete(packet.action);
                held.set(packet.nonce, () => emit(name, packet, ...rest));
                observer.resolve(packet);
                return true;
              }
            }
            return emit(name, packet, ...rest);
          };
          return child;
        },
      );
      syncBuiltinESMExports();
      try {
        rawService = await startContextProcess(args);
        return rawService;
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    },
  }).ready;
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
  const executable = await realpath(
    new URL("../fixtures/codex-interactive-app-server.mjs", import.meta.url),
  );
  const profiles = createManagedPilotProfiles({
    records: [
      profileRecord({
        executableIdentity: {
          realpath: executable,
          sha256: createHash("sha256")
            .update(await readFile(executable))
            .digest("hex"),
        },
      }),
    ],
  });
  const composition = claimAtomicManagedComposition({
    runtime,
    store,
    service,
  });
  const attached = await composition.attachAuthority({
    profiles,
    approvalId: "fixture-approval",
    authorizationVersion: 1,
    approvedRecords: [
      {
        approvalId: "fixture-approval",
        approvalRevision: 1,
        status: "approved",
        decisionRef: "synthetic-main-original",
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
        workspaceRealpath: workspace,
        profileId: "profile",
        profileRevision: 1,
        contractVersion: "contract-v1",
        costApprovalId: "cost-local-ref",
        maximumExplicitSubmissions: 2,
      },
    ],
  });
  const authSource = createManagedInteractiveAuthSource({
    ...attached,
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
        "synthetic fixture completion",
      );
    },
  });
  const auth = claimManagedInteractiveAuthSource({
    source: authSource,
    service: rawService,
  });
  t.after(() => auth.close());
  await claimContextInteractiveAuthService(rawService).declare(authSource);
  const route = composition.claimRoute(attached);
  const inspection = route.fork.inspect(
    { ...attached, activationId: "main-fork-sender" },
    () => {},
  );
  const association = inspection.association;
  await inspection.decision;
  await route.fork.enrollFresh(association).decision;
  let original, packet, sourceKey;
  const runtimeRoute = claimRuntimeManagedRoute({
    runtime,
    async consume(proof, _id, event) {
      original = proof;
      sourceKey = event.messageId;
      packet = route.fork.dispatchPilot(
        association,
        { sourceKey: event.messageId, body: event.text, references: [] },
        () => check(),
        proof,
      );
      await packet.decision;
      return { status: "received" };
    },
  });
  runtimeRoute.fence(route.claim.binding);
  Atomics.add(wsGate, 0, 1);
  Atomics.notify(wsGate, 0);
  await until(
    () => Atomics.load(wsGate, 4) === 1,
    "original isolated ingress ACK",
  );
  assert.ok(packet);
  const source = claimContextManagedOutboundSource({
    service: rawService,
    routeAssociation: association,
    sourceKey,
  });
  const mainSource = route.claimOutboundSource({ proof: original, source });
  const outbox = await readyOutbox.promise;
  return {
    f,
    live,
    composition,
    route,
    attached,
    owner,
    service: rawService,
    source,
    mainSource,
    original,
    outbox,
    sdkResult,
    entered,
    sdkCalls,
    clients,
    requests,
    replies,
    register(senderHandle) {
      sender = senderHandle;
    },
    setCheck(fn) {
      check = fn;
    },
    setSdkRead(fn) {
      onSdkRead = fn;
    },
    setReplyMutation(fn) {
      mutateReply = fn;
    },
    hold(action) {
      const observer = deferred();
      waitFor.set(action, observer);
      return observer.promise;
    },
    release(nonce) {
      const deliver = held.get(nonce);
      assert.ok(deliver);
      held.delete(nonce);
      deliver();
    },
  };
}
