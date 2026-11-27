import { ConversationStore } from "../src/conversation-store.mjs";
import { assertSharedSuccessorBudget } from "./helpers/assert-owner-successor-budget.mjs";
import { assertTargetConnections } from "../scripts/release/owner-pilot-site.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";
import { independentApproval, independentLoginRenewal, ownerApprovals } from "../src/managed-owner-pilot-contract.mjs";
import { inspectPredecessor, inspectZeroSubmission } from "../src/owner-pilot-successor-ledger.mjs";
import { restrictedFixtureThreadId } from "./helpers/restricted-auth-stdio.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import fsPromises, { readFile, realpath, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, Worker } from "node:worker_threads";
import {
  claimAtomicManagedComposition,
  createIsolatedFeishuAdapter,
  startAtomicManagedFixturePilot,
  startAtomicOwnerPilotInputs,
} from "../src/main.mjs";
import { claimContextInteractiveAuthService, startContextProcess } from "../src/context-process.mjs";
import { applyDecision } from "../src/core.mjs";
import { inspectOwnerPilotPreflight, resolveOwnerPilotApproval } from "../src/managed-owner-pilot-preflight.mjs";
import {
  AUTHORITY_CHANNEL,
  MANAGED_OUTBOUND_READY_CHANNEL,
} from "../src/context-protocol.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  OUTBOUND_LIMITS,
} from "../src/managed-outbound-protocol.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as restricted } from "../src/codex-restricted-app-server-profile.mjs";
import { createManagedInteractiveAuthSource } from "../src/managed-interactive-auth-source.mjs";
import { readManagedMigrationPreflight } from "../src/managed-migration-preflight.mjs";
import { createManagedRuntimeRoute } from "../src/managed-runtime-route.mjs";
import { createManagedCodexRestricted170PilotProfiles, createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import { acquirePluginOwner } from "../src/plugin-owner.mjs";
import { deferred, fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { profileRecord } from "./helpers/managed-pilot-fixture.mjs";

const workspaceName = "fixture-workspace";
const chatId = "FIXTURE-NEW-GROUP";
const workerURL = new URL(
  "data:text/javascript," +
    encodeURIComponent(`
import { parentPort, workerData } from "node:worker_threads";
import { runFeishuWsWorker } from "${new URL("../src/feishu-ws-worker.mjs", import.meta.url).href}";
let receive, syntheticSocket;
const sdk = {
  EventDispatcher: class { register(h) { receive = h["im.message.receive_v1"]; return this; } },
  WSClient: class {
    constructor(o) { syntheticSocket = this; this.options = o; }
    getConnectionStatus() { return { state: this.state }; }
    start() { this.state = "connected"; this.options.onReady(); }
    close() { this.state = "idle"; }
  },
};
const fixturePort = workerData.fixturePort;
fixturePort.on("message", (event) => {
  if (!event.syntheticSdkState) return receive(event);
  syntheticSocket.state = event.syntheticSdkState;
  if (syntheticSocket.state === "connected") syntheticSocket.options.onReconnected();
  else syntheticSocket.options.onReconnecting();
});
parentPort.on("message", (encoded) => {
  const frame = JSON.parse(encoded);
  if (frame.type === "ack") fixturePort.postMessage({ ack: frame.payload.seq });
});
runFeishuWsWorker({
  port: { on: (...args) => parentPort.on(...args), postMessage: (frame) => parentPort.postMessage(frame),
    close() { fixturePort.close(); parentPort.close(); } },
  sdk,
});
`),
);

async function eventually(read, accept, label, waitMs = 6000) {
  const until = performance.now() + waitMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert(performance.now() < until, label + ": " + JSON.stringify(value));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(
  t,
  {
    withholdAuthAck = false,
    executableDigest,
    mode = "worker-normal",
    pilotChatType = "group",
    historyFixture = false,
    sdkReply,
    admissionReceiptLost = false,
    onIngressResult,
    onOutboundReady,
    onOutboundReply,
    retainedFailureFixture = false,
    preflightOnly = false,
    restrictedFixture = false,
    nativeLoginBoundary = false,
    nativeThreadOpen = false,
    wireLab,
    loseNativeBoundaryReply,
    holdSecondSubmit = false,
    exitBeforeLogin = false,
    ownerTerminalState = { connected: true },
    onOwnerStopReceipt,
  } = {},
) {
  const f = await fixture(retainedFailureFixture ? undefined : t);
  const seed = await f.seed();
  await seed.transact((state) => state.projects[0].allowedChatIds.push(chatId));
  const workspace = await realpath(join(f.base, "workspace"));
  await writeFile(
    join(workspace, ".interactive-mode.json"),
    JSON.stringify({ mode }),
  );
  const wsFrames = [],
    wsAcks = new Set(),
    authFrames = [],
    authCutoffs = [],
    forkFrames = [],
    sdkCalls = [],
    pilotNotices = [],
    clients = [],
    closePosts = [],
    challenges = [];
  let inputPort, child, rawService;
  f.config.connectionFactory = (inputs) =>
    createIsolatedFeishuAdapter({
      ...inputs,
      ...(onIngressResult
        ? {
            callbacks: {
              ...inputs.callbacks,
              onMessage(event) {
                const original = inputs.callbacks.onMessage(event);
                Promise.prototype.then.call(
                  original,
                  () => onIngressResult(event, "fulfilled"),
                  () => onIngressResult(event, "rejected"),
                );
                return original;
              },
            },
          }
        : {}),
      sdk: {
        AppType: { SelfBuild: 0 },
        Client: class {
          constructor() {
            clients.push(this);
          }
          request() {
            return Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
          }
          im = {
            message: {
              create(input) {
                if (input.data.uuid?.startsWith("owner-admitted-")) {
                  pilotNotices.push(input);
                  return Promise.resolve({ code: 0, data: admissionReceiptLost ? {} :
                    { message_id: "fixture-admission-" + pilotNotices.length } });
                }
                const index = f.counts.sends++;
                sdkCalls.push({ receiver: this, input });
                return sdkReply
                  ? sdkReply(index, input)
                  : Promise.resolve({
                      code: 0,
                      data: { message_id: "fixture-receipt-" + (index + 1) },
                    });
              },
            },
          };
        },
      },
      workerFactory(_entry, options) {
        const { port1, port2 } = new MessageChannel();
        inputPort = port1;
        t.after(() => port1.close());
        port1.on("message", ({ ack }) => wsAcks.add(ack));
        const ws = new Worker(workerURL, {
          ...options,
          workerData: { fixturePort: port2 },
          transferList: [port2],
        });
        ws.on("message", (frame) => wsFrames.push(JSON.parse(frame)));
        return ws;
      },
    });
  let fixtureOwner;
  const restrictedTrace = join(workspace, ".restricted-rpc.jsonl");
  let renewalIssuerPort;
  if (restrictedFixture === "observed") f.config.ownerPilotStartupInputs = {
    sourceCommit: restricted.buildSourceCommit, stableAdministratorInputs: true, independentConfigServer: "absent",
  };
  if (restrictedFixture) {
    const issue = f.config.issueBootstrapProof;
    f.config.issueBootstrapProof = (owner) => {
      fixtureOwner = owner;
      return issue(owner);
    };
  }
  const originalFork = childProcess.fork;
  const physicalClose = deferred();
  const startOverrides = {
    ...(restrictedFixture ? { orca: {
      async workspaces() { return []; },
      async terminals(p) {
        ownerTerminalState.reads = (ownerTerminalState.reads ?? 0) + 1;
        return [{ handle: p.terminalHandle, worktreeId: p.worktreeId, agentIdentity: p.harness,
          connected: ownerTerminalState.connected, writable: ownerTerminalState.connected, orphaned: !ownerTerminalState.connected }];
      },
      async send() {
        f.counts.models++;
        if (restrictedFixture === "observed" && !ownerTerminalState.connected)
          return { status: "blocked", errorCode: "terminal_binding_missing" };
        return { status: "turn_started" };
      },
    } } : {}),
    async contextFactory(args) {
      const mock = t.mock.method(
        childProcess,
        "fork",
        (entry, argv, options) => {
          if (wireLab) {
            assert.equal(process.env.CINGCING_GROUP_TEST_ENTRY, undefined);
            assert.equal(entry instanceof URL ? fileURLToPath(entry) : entry, join(dirname(wireLab), "context-worker.mjs"));
          }
          if (restrictedFixture) {
            const preload = new URL(renewalIssuerPort ? "./fixtures/restricted-prelogin-probe.mjs" : nativeLoginBoundary ? "./fixtures/restricted-native-login-boundary.mjs" : "./fixtures/restricted-worker-provider.mjs", import.meta.url);
            preload.searchParams.set("trace", restrictedTrace);
            if (renewalIssuerPort) {
              preload.searchParams.set("issuerPort",String(renewalIssuerPort));
              preload.searchParams.set("dropReply","issuer-403");
            }
            if (nativeLoginBoundary) preload.searchParams.set("ledger", args.databasePath);
            if (nativeThreadOpen) preload.searchParams.set("open", "native");
            if (wireLab) preload.searchParams.set("wireLab", wireLab);
            if (loseNativeBoundaryReply) preload.searchParams.set("lose", loseNativeBoundaryReply);
            if (holdSecondSubmit) preload.searchParams.set("holdSecondSubmit", "1");
            if (exitBeforeLogin) preload.searchParams.set("dropReply", typeof exitBeforeLogin === "string" ? exitBeforeLogin : "initialize");
            if (restrictedFixture === "lost") preload.searchParams.set("dropReply", "turn/start");
            options = { ...options, execArgv: [...options.execArgv, "--import", preload.href] };
          }
          child = originalFork(
            process.env.CINGCING_GROUP_TEST_ENTRY
              ? join(dirname(process.env.CINGCING_GROUP_TEST_ENTRY), "context-worker.mjs")
              : entry,
            argv,
            historyFixture
              ? {
                  ...options,
                  execArgv: [
                    ...options.execArgv,
                    "--import",
                    new URL(
                      "./fixtures/prompt-history-worker-preload.mjs",
                      import.meta.url,
                    ).href,
                  ],
                  env: {
                    ...options.env,
                    CINGCING_TEST_PROMPT_HISTORY_DB: args.databasePath,
                  },
                }
              : options,
          );
          child.once("close", (code, signal) =>
            physicalClose.resolve({ code, signal }),
          );
          let stopRequestId;
          const emit = child.emit;
          child.emit = function (type, ...values) {
            if (type === "message" && stopRequestId && values[0]?.id === stopRequestId && onOwnerStopReceipt) {
              onOwnerStopReceipt(() => Reflect.apply(emit, this, [type, ...values]));
              return true;
            }
            if (
              type === "message" &&
              values[0]?.channel === MANAGED_OUTBOUND_CHANNEL &&
              onOutboundReply
            ) {
              onOutboundReply(values[0], () =>
                Reflect.apply(emit, this, [type, ...values]),
              );
              return true;
            }
            if (
              type === "message" &&
              values[0]?.channel === MANAGED_OUTBOUND_READY_CHANNEL &&
              onOutboundReady
            ) {
              onOutboundReady(values[0], () =>
                Reflect.apply(emit, this, [type, ...values]),
              );
              return true;
            }
            if (
              type === "message" &&
              values[0]?.channel === "managed-interactive-auth-v1"
            ) {
              authFrames.push(values[0].action);
              if(values[0].action==="challenge") authCutoffs.push(values[0].grantDeadline);
              if (values[0].action === "declared" && withholdAuthAck) {
                withholdAuthAck(() =>
                  Reflect.apply(emit, this, [type, ...values]),
                );
                return true;
              }
            }
            return Reflect.apply(emit, this, [type, ...values]);
          };
          const send = child.send.bind(child);
          child.send = (frame, ...args) => {
            if (frame?.action === "ownerPilotStopReceipt") stopRequestId = frame.id;
            if (frame?.channel)
              forkFrames.push({ channel: frame.channel, action: frame.action });
            if (frame?.action === "close") closePosts.push(frame.id);
            return send(frame, ...args);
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
  };
  const live = await f.start(startOverrides).ready;
  await live.recovery;
  assert.equal(live.store.snapshot().projects[0].connectionStatus, "connected");
  await f.handlers.get("context-service")({
    nodeExecutable: process.execPath,
    projectIds: ["p"],
  });
  const service = live.runtime.contextJournal.service;
  const scope = {
    projectId: "p",
    channelId: (pilotChatType === "group" ? "group:" : "private:") + chatId,
    agentId: "owner",
  };
  await service.control("registerAgent", { projectId: "p", agentId: "owner" });
  const routerAgent = historyFixture ? "router-peer" : "owner";
  if (historyFixture)
    await service.control("registerAgent", {
      projectId: "p",
      agentId: routerAgent,
    });
  await service.control("registerChannel", {
    projectId: "p",
    channelId: scope.channelId,
    mainAgentId: routerAgent,
    kind: pilotChatType === "group" ? "group" : "private",
  });
  const executable = await realpath(
    new URL("./fixtures/codex-interactive-app-server.mjs", import.meta.url),
  );
  const profiles = createManagedPilotProfiles({
    records: [
      profileRecord({
        executableIdentity: {
          realpath: executable,
          sha256:
            executableDigest ??
            createHash("sha256")
              .update(await readFile(executable))
              .digest("hex"),
        },
      }),
    ],
  });
  const claimed = claimAtomicManagedComposition({
    runtime: live.runtime,
    store: live.store,
    service,
  });
  const approval = {
    approvalId: "fixture-approval",
    approvalRevision: 1,
    status: "approved",
    decisionRef: "synthetic-fixture-record",
    scope,
    sourceAudience: { externalChatId: chatId, chatType: pilotChatType },
    actorId: "FAKE-OWNER",
    endpoint: {
      endpointId: "fixture-endpoint",
      appId: "FAKE-APP",
      brand: "feishu",
      ownerId: "FAKE-OWNER",
    },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspace,
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract-v1",
    costApprovalId: "cost-local-ref",
    maximumExplicitSubmissions: 2,
  };
  const original = preflightOnly ? undefined : await claimed.attachAuthority({
    profiles,
    approvedRecords: [approval],
    approvalId: approval.approvalId,
    authorizationVersion: 1,
  });
  async function ingress(
    id,
    text,
    audience = { chatId, chatType: pilotChatType },
    { waitForAck = true, eventId = "event-" + id, actorId = "FAKE-OWNER" } = {},
  ) {
    const observation = wsFrames.length;
    inputPort.postMessage({
      event_id: eventId,
      sender: { sender_type: "user", sender_id: { open_id: actorId } },
      message: {
        message_id: id,
        chat_id: audience.chatId,
        chat_type: audience.chatType,
        message_type: "text",
        mentions: [{ id: { open_id: "FAKE-BOT" } }],
        content: JSON.stringify({ text }),
      },
    });
    await eventually(
      () => wsFrames.slice(observation),
      (frames) => {
        const seq = frames.find(
          (x) => x.type === "canonical-event" && x.payload.eventId === eventId,
        )?.seq;
        return seq !== undefined && (!waitForAck || wsAcks.has(seq));
      },
      "original isolated ingress acknowledgment",
    );
  }
  const sql = historyFixture
    ? null
    : new DatabaseSync(join(f.domain.actualRoot, "conversations.sqlite"), {
        readOnly: true,
        timeout: 100,
      });
  t.after(() => sql?.close());
  function historyEvidence(action, count) {
    assert(historyFixture);
    const nonce = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.off("message", onReply);
        reject(Error("history fixture child did not reply"));
      }, 2000);
      function onReply(message) {
        const reply = message?.promptHistoryFixture;
        if (reply?.nonce !== nonce) return;
        child.off("message", onReply);
        clearTimeout(timer);
        if (reply.evidence.fixtureError)
          reject(Error(reply.evidence.fixtureError));
        else resolve(reply.evidence);
      }
      child.on("message", onReply);
      child.send({ promptHistoryFixture: { nonce, action, count } });
    });
  }
  function rows() {
    return sql
      .prepare(
        `
      SELECT d.source_key, d.id AS dispatch, d.message, d.session,
             t.id AS turn, t.generation, t.provider_turn, t.input_json,
             o.id AS outbox, o.logical_key, y.state, y.attempt_id,
             y.external_message_id, y.receipt_id, r.text AS result, s.target_json
      FROM managed_dispatches d
      JOIN managed_turns t ON t.task=d.task AND t.message=d.message AND t.session=d.session
      JOIN managed_results r ON r.turn_id=t.id
      JOIN managed_outbox o ON o.turn_id=t.id
      JOIN managed_deliveries y ON y.outbox_id=o.id AND y.dispatch=d.id
      JOIN managed_send_targets s ON s.dispatch=d.id AND s.target_digest=y.target_digest
      ORDER BY o.seq
    `,
      )
      .all();
  }
  return {
    ...f,
    live,
    claimed,
    original,
    service,
    rawService,
    fixtureOwner,
    restrictedTrace,
    child,
    physicalClose,
    authFrames,
    authCutoffs,
    forkFrames,
    sdkCalls,
    pilotNotices,
    syntheticSdkState: (value) => inputPort.postMessage({ syntheticSdkState: value }),
    clients,
    closePosts,
    workspace,
    approval,
    challenges,
    ingress,
    rows,
    sql,
    routerAgent,
    historyEvidence,
    closeCurrent() { return f.handle.close(); },
    async restart({ successor = false, dropLogin = false, dropOpen = false, acceptedExit = false, holdLogin = false, recoveredOperation, native = false, issuerPort, siteCheck } = {}) {
      renewalIssuerPort = issuerPort;
      if (native) nativeLoginBoundary = true;
      wsAcks.clear();
      if (recoveredOperation) {
        f.config.recoveredOwnerOperationId = recoveredOperation;
        f.config.assertOwnerPilotSiteCurrent = siteCheck ?? (() => {});
      }
      if (successor) exitBeforeLogin = holdLogin === "deadline" ? "grant-timers" :
        holdLogin === "write-unknown" ? "login-start-write-gate" :
        holdLogin ? "login-start-gate" : acceptedExit ? "exit-after-accept" : dropOpen ? "thread/start" : dropLogin ? "account/login/start" : false;
      const restarted = await f.start(successor || nativeLoginBoundary ? startOverrides : {}).ready;
      await restarted.recovery;
      assert.equal(
        restarted.store.snapshot().projects[0].connectionStatus,
        "connected",
      );
      return restarted;
    },
    start(pilot, overrides = {}) {
      return startAtomicManagedFixturePilot({
        runtime: live.runtime,
        store: live.store,
        service,
        pilot,
        ...overrides,
      });
    },
    options: {
      ...original,
      startupInputs: {
        sourceCommit: "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a",
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
      },
      accountPredicate: {
        email: "fixture@example.invalid",
        planType: "plus",
        workspaceName,
      },
      onChallenge(value) {
        challenges.push(value);
        writeFileSync(
          join(workspace, ".interactive-user-verified"),
          "synthetic user completion",
        );
      },
    },
    async trace() {
      try {
        const lines = await readFile(
          join(workspace, ".interactive-trace.jsonl"),
          "utf8",
        );
        return lines.trim().split("\n").filter(Boolean).map(JSON.parse);
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

test(
  "Main's original isolated ingress automatically sends two same-thread canonical outboxes",
  { timeout: 20000 },
  async (t) => {
    const receipts = [deferred(), deferred()];
    const notices = [];
    t.after(() => {
      for (const receipt of receipts)
        receipt.resolve({ code: 0, data: { message_id: "fixture-cleanup" } });
    });
    const f = await setup(t, {
      sdkReply(index) {
        assert(index < receipts.length);
        return receipts[index].promise;
      },
      onOutboundReady(packet, deliver) {
        notices.push(packet.sourceKey);
        deliver();
        deliver(); // Same authenticated fork frame twice, still one source job.
      },
    });
    assert.equal((await f.start(f.options)).state, "enabled");
    const first = "  first fixture body  ";
    const second = "  second fixture body  ";
    await f.ingress("T1", first);
    await eventually(
      () => f.sdkCalls.length,
      (n) => n === 1,
      "first automatic original SDK call",
    );
    await f.ingress("T1", first);
    assert.equal(f.rows().length, 1);
    await f.ingress("T2", second);
    await eventually(
      () => f.sdkCalls.length,
      (n) => n === 2,
      "second automatic original SDK call",
    );
    assert.deepEqual(
      f.rows().map((row) => row.state),
      ["sending", "sending"],
    );
    receipts[1].resolve({
      code: 0,
      data: { message_id: "fixture-external-2" },
    });
    await eventually(
      f.rows,
      (value) => value[0]?.state === "sending" && value[1]?.state === "sent",
      "the second receipt finishes while the first original request remains held",
    );
    receipts[0].resolve({
      code: 0,
      data: { message_id: "fixture-external-1" },
    });
    const rows = await eventually(
      f.rows,
      (value) =>
        value.length === 2 && value.every((row) => row.state === "sent"),
      "both exact canonical receipts",
    );
    await f.ingress("T3", "third fixture body");
    const trace = await f.trace();
    const turns = trace.filter((frame) => frame.method === "turn/start");
    assert.equal(f.challenges.length, 1);
    assert.equal(
      trace.filter((frame) => frame.method === "account/login/start").length,
      1,
    );
    assert.equal(
      trace.filter((frame) => frame.method === "thread/start").length,
      1,
    );
    const methods = trace.map((frame) => frame.method);
    assert.ok(methods.indexOf("account/read") >= 0);
    assert.ok(
      methods.indexOf("account/read") < methods.indexOf("thread/start"),
    );
    assert.ok(methods.indexOf("mcpServerStatus/list") >= 0);
    assert.ok(
      methods.indexOf("mcpServerStatus/list") < methods.indexOf("thread/start"),
    );
    assert.deepEqual(
      trace
        .filter((frame) => frame.params?.developerInstructions)
        .map((frame) => frame.params.developerInstructions),
      ["Read only the current authorized conversation."],
    );
    assert.deepEqual(
      turns.map((frame) => frame.params.threadId),
      ["owned-thread", "owned-thread"],
    );
    assert.equal(turns[1].params.input.length, 1);
    assert.equal(JSON.stringify(turns[1]).includes(first.trim()), false);
    const activation =
      f.live.store.snapshot().managedRuntimeRoutes.activations[0];
    assert.deepEqual(
      activation.sources.map((s) => [s.sourceKey, s.state, s.dispatchId]),
      rows.map((row) => [row.source_key, "admitted", row.dispatch]),
    );
    assert.equal(rows[0].session, rows[1].session);
    assert.equal(rows[0].generation, rows[1].generation);
    for (const key of [
      "dispatch",
      "message",
      "turn",
      "outbox",
      "logical_key",
    ]) {
      assert.ok(rows[0][key] && rows[1][key]);
      assert.notEqual(rows[0][key], rows[1][key]);
    }
    for (const [i, row] of rows.entries()) {
      const n = i + 1;
      assert.equal(row.source_key, "T" + n);
      assert.equal(row.provider_turn, "turn-" + n);
      assert.equal(row.result, "answer turn-" + n);
      const item = JSON.parse(turns[i].params.input[0].text);
      assert.deepEqual(item, {
        current: { messageId: row.message, seq: n, body: i ? second : first },
        references: [],
      });
      assert.deepEqual(JSON.parse(row.input_json), item);
      const target = JSON.parse(row.target_json);
      assert.equal(target.sourceKey, row.source_key);
      assert.equal(target.externalChatId, chatId);
      assert.equal(target.endpointId, "fixture-endpoint");
      assert.equal(row.state, "sent");
      assert.ok(row.attempt_id && row.receipt_id);
      assert.equal(row.external_message_id, "fixture-external-" + n);
      const { receiver, input } = f.sdkCalls[i];
      assert.equal(receiver, f.clients[0].im.message);
      assert.equal(input.data.uuid, row.outbox);
      assert.equal(input.data.receive_id, target.externalChatId);
      assert.deepEqual(input.params, { receive_id_type: "chat_id" });
      assert.deepEqual(JSON.parse(input.data.content), { text: row.result });
    }
    assert.equal(f.counts.models, 0);
    assert.equal(f.counts.sends, 2);
    assert.equal(f.clients.length, 1);
    assert.deepEqual(notices, ["T1", "T2"]);
    for (const action of ["prepare", "begin", "complete"])
      assert.equal(
        f.forkFrames.filter((frame) => frame.action === action).length,
        2,
      );
    assert.equal(
      f.sql
        .prepare(
          "SELECT count(*) AS n FROM managed_deliveries WHERE state='sent'",
        )
        .get().n,
      2,
    );
    assert.equal(
      f.sql.prepare("SELECT count(*) AS n FROM managed_dispatches").get().n,
      2,
    );
    await f.handle.close();
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    const { home } = JSON.parse(
      await readFile(join(f.workspace, ".interactive-process.json"), "utf8"),
    );
    await assert.rejects(readFile(join(home, "config.toml")), {
      code: "ENOENT",
    });
    const stopped = f.sql
      .prepare("SELECT role, exit_receipt FROM managed_processes")
      .all();
    assert.deepEqual(stopped.map((row) => row.role).sort(), [
      "app-server",
      "probe",
    ]);
    assert(stopped.every((row) => row.exit_receipt));
  },
);

const declarations = (f) =>
  f.forkFrames.filter((item) => item.action === "declare");
const routeRequests = (f) =>
  f.forkFrames.filter((item) => item.channel === "managed-route-v1");

function holdDenyPublication(t, f, { afterRename = false } = {}) {
  const entered = deferred();
  const release = deferred();
  const rename = fsPromises.rename;
  let held = false;
  const mock = t.mock.method(
    fsPromises,
    "rename",
    async (source, destination) => {
      if (!held && destination === f.live.store.file) {
        const candidate = JSON.parse(await readFile(source, "utf8"));
        const row = candidate.managedRuntimeRoutes?.activations[0];
        if (row?.state === "activating") {
          held = true;
          if (afterRename) await rename(source, destination);
          entered.resolve(row);
          await release.promise;
          if (afterRename) return;
        }
      }
      return rename(source, destination);
    },
  );
  syncBuiltinESMExports();
  return {
    entered,
    release,
    restore() {
      mock.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

test("authentication waits for the original deny publication and activation consumes the same row", async (t) => {
  const f = await setup(t);
  const publication = holdDenyPublication(t, f);
  const start = f.start(f.options);
  try {
    const intent = await publication.entered.promise;
    assert.equal(intent.code, "activation_pending");
    assert.equal(intent.enrollmentId, null);
    assert.deepEqual(intent.sources, []);
    assert.deepEqual(declarations(f), []);
    assert.deepEqual(routeRequests(f), []);
    assert.throws(() => f.start(f.options), {
      code: "atomic_managed_unavailable",
    });
    await f.ingress(
      "while-publication-held",
      "original callback before Core ACK",
    );
    assert.equal(f.counts.models, 0);
    publication.release.resolve();
    assert.deepEqual(await start, {
      state: "enabled",
      activationId: intent.activationId,
    });
    const [active] = f.live.store.snapshot().managedRuntimeRoutes.activations;
    assert.equal(active.activationId, intent.activationId);
    assert.equal(active.state, "enabled");
    assert.deepEqual(active.sources, []);
    assert.equal(declarations(f).length, 1);
  } finally {
    publication.release.resolve();
    await start.catch(() => {});
    publication.restore();
  }
});

test(
  "reserve decision can expire while Main close still owns the original publication",
  { timeout: 11000 },
  async (t) => {
    const f = await setup(t);
    const publication = holdDenyPublication(t, f, { afterRename: true });
    const start = f.start(f.options);
    try {
      const intent = await publication.entered.promise;
      const onDisk = JSON.parse(await readFile(f.live.store.file, "utf8"));
      assert.deepEqual(onDisk.managedRuntimeRoutes.activations, [intent]);
      assert.equal(f.live.store.snapshot().managedRuntimeRoutes, undefined);
      assert.deepEqual(declarations(f), []);
      // The owner must still join the original write after the bounded decision.
      await assert.rejects(start, {
        code: "activation_unconfirmed",
        outcome: "outcome_unknown",
      });
      let closed = false;
      const closing = f.handle.close().then(() => {
        closed = true;
      });
      assert.deepEqual(await f.physicalClose.promise, {
        code: 0,
        signal: null,
      });
      assert.equal(
        closed,
        false,
        "physical worker exit cannot finish the held original Store publication",
      );
      publication.release.resolve();
      await closing;
      assert.deepEqual(declarations(f), []);
      assert.deepEqual(routeRequests(f), []);
      const reopened = await f.restart();
      assert.deepEqual(
        reopened.store.snapshot().managedRuntimeRoutes.activations,
        [intent],
      );
      await f.ingress(
        "after-late-publication",
        "late original publication remains deny-only",
      );
      assert.equal(f.counts.models, 0);
    } finally {
      publication.release.resolve();
      await start.catch(() => {});
      publication.restore();
    }
  },
);

function ownerDecisionFixture(f) {
  const project = f.claimed.snapshot().projects[0];
  const owner = Object.fromEntries(
    ["workspacePath", "worktreeId", "terminalHandle", "harness"].map(
      (key) => [key, project[key]],
    ),
  );
  const privateChatId = "fixture-original-owner-dm";
  const contract = (id, choice, alternatives) => ({
    id, version: 1, choice,
    options: [choice, ...alternatives].map((id) => ({
      id, label: "Synthetic display label\n" + id,
    })),
  });
  const decisions = {
    trial: contract("e9b86a3d-495f-4114-9b3e-8cc4eb794881",
      "current_subscription_readonly", ["specify_account_model", "defer_real_trial"]),
    isolatedLogin: contract("38c2f6b4-6d13-4289-836a-d664870e89be",
      "allow_same_account_ephemeral_login", ["keep_existing_login_only"]),
  };
  const request = {
    projectId: project.id, appId: project.appId, ownerId: project.ownerId,
    bindingRevision: project.bindingRevision ?? 0, owner,
    audience: { chatId: privateChatId, chatType: "p2p" },
  };
  return { project, owner, decisions, privateChatId, request, async publish() {
    const now = Date.now();
    await f.claimed.transact((state) => {
      for (const expected of Object.values(decisions)) {
        const messageId = randomUUID(), eventId = randomUUID();
        const target = { id: "owner", ...owner };
        const decision = {
          id: expected.id, projectId: project.id, version: expected.version,
          title: "Synthetic " + expected.choice,
          options: expected.options, target, messageId, status: "pending",
          createdAt: now - 2000, expiresAt: now + 60000,
        };
        const value = {
          projectId: project.id, decisionId: expected.id,
          version: expected.version, choice: expected.choice,
        };
        state.decisions.push(decision);
        state.messages.push({
          id: randomUUID(), projectId: project.id, direction: "outbound",
          kind: "decision", decisionId: expected.id, target,
          status: "sent", externalId: messageId, sentAt: now - 1000,
        });
        assert.equal(applyDecision(state, {
          ...value, actorId: project.ownerId, eventId: `${project.id}:card:${eventId}`,
        }, now).status, "applied");
        state.messages.push({
          id: randomUUID(), projectId: project.id, direction: "inbound",
          kind: "decision", target, status: "received", createdAt: now,
          source: { eventId, messageId, chatId: privateChatId, actorId: project.ownerId, value },
        });
      }
    });
  } };
}

test("owner pilot preflight evaluates only original private Core decision receipts", async (t) => {
  const f = await setup(t, { preflightOnly: true });
  const { project, owner, decisions, privateChatId, request, publish } = ownerDecisionFixture(f);
  const inspect = (patch = {}) => inspectOwnerPilotPreflight({
    runtime: f.live.runtime, store: f.live.store, service: f.service,
    request, ...patch,
  });
  const panel = (input = { projectId: project.id }) =>
    f.handlers.get("inspect-owner-pilot")(input);
  assert.deepEqual(await panel(), { status: "refused", reason: "decision_missing" });
  assert.deepEqual(await panel({ projectId: project.id, approvedRecords: [] }), {
    status: "refused", reason: "invalid_request",
  });
  assert.deepEqual(inspect(), { status: "refused", reason: "decision_missing" });
  await publish();
  assert.deepEqual(await panel(), {
    status: "matched", liveEligibility: "unqualified", coreFresh: false, ledger: { status: "unbound" },
    unverified: ["account_identity", "workspace_identity", "real_round_budget"],
  });
  const original = f.claimed.snapshot();
  const assertReadOnly = async (run) => {
    const persisted = await readFile(f.live.store.file, "utf8");
    const frames = f.forkFrames.slice();
    run();
    assert.equal(await readFile(f.live.store.file, "utf8"), persisted);
    assert.deepEqual(f.forkFrames, frames);
  };
  await t.test("matches and leaves account, workspace and budget unverified", () =>
    assertReadOnly(() => assert.deepEqual(inspect(), {
      status: "matched", liveEligibility: "unqualified",
      projectId: project.id, bindingRevision: request.bindingRevision,
      channelId: "private:" + privateChatId, targetId: "owner",
      unverified: ["account_identity", "workspace_identity", "real_round_budget"],
    })),
  );
  for (const [id, choice] of [
    [decisions.trial.id, "specify_account_model"],
    [decisions.trial.id, "defer_real_trial"],
    [decisions.isolatedLogin.id, "keep_existing_login_only"],
  ]) {
    await t.test(`a complete ${choice} receipt cannot become a match`, async () => {
      await f.claimed.transact((state) => {
        state.decisions.find((d) => d.id === id).choice = choice;
        state.messages.find((m) => m.source?.value?.decisionId === id)
          .source.value.choice = choice;
      });
      try {
        await assertReadOnly(() => assert.deepEqual(inspect(), {
          status: "refused", reason: "decision_contract_mismatch",
        }));
      } finally {
        await f.claimed.transact((state) => {
          state.decisions = structuredClone(original.decisions);
          state.messages = structuredClone(original.messages);
        });
      }
    });
  }
  await t.test("caller options cannot replace a reviewed option contract", async () => {
    const options = decisions.isolatedLogin.options.slice(0, 1);
    await f.claimed.transact((state) => { state.decisions[1].options = options; });
    try {
      await assertReadOnly(() => {
        assert.deepEqual(inspect(), { status: "refused", reason: "decision_contract_mismatch" });
        assert.deepEqual(inspect({
          request: { ...request, ...decisions, isolatedLogin: { ...decisions.isolatedLogin, options } },
        }), { status: "refused", reason: "invalid_request" });
      });
    } finally {
      await f.claimed.transact((state) => { state.decisions = structuredClone(original.decisions); });
    }
  });
  const negatives = [
    ["missing one decision", "decision_missing", (s) => s.decisions.pop()],
    ["decision copied across projects", "decision_project_mismatch",
      (s) => { s.decisions[0].projectId = "foreign"; }],
    ["superseding version", "decision_version_mismatch",
      (s) => s.decisions.push({ ...s.decisions[0], version: 2 })],
    ["same title and option contract with a different decision ID", "decision_missing", (s) => {
      const otherId = randomUUID();
      s.decisions[1].id = otherId;
      s.messages.find((m) => m.decisionId === decisions.isolatedLogin.id).decisionId = otherId;
      s.messages.find((m) => m.source?.value?.decisionId === decisions.isolatedLogin.id)
        .source.value.decisionId = otherId;
    }],
    ["renamed option ID", "decision_contract_mismatch",
      (s) => { s.decisions[0].options[1].id = "a_different_option"; }],
    ["stale owner target with same terminal", "owner_binding_mismatch",
      (s) => { s.decisions[0].target.worktreeId = "old"; }],
    ["new binding revision", "owner_binding_mismatch",
      (s) => { s.projects[0].bindingRevision = request.bindingRevision + 1; }],
    ["current private route points elsewhere", "owner_binding_mismatch", (s) => {
      s.projects[0].defaultTarget = "foreign";
      s.projects[0].targets = [{ ...owner, id: "foreign", label: "Other", terminalHandle: "another-terminal" }];
    }],
    ["wrong original actor", "card_receipt_mismatch",
      (s) => { s.messages.find((m) => m.direction === "inbound").source.actorId = "foreign"; }],
    ["wrong original card message", "card_receipt_mismatch",
      (s) => { s.messages.find((m) => m.direction === "inbound").source.messageId = "wrong"; }],
    ["wrong original private chat", "card_receipt_mismatch",
      (s) => { s.messages.find((m) => m.direction === "inbound").source.chatId = "wrong"; }],
    ["missing sent receipt", "card_receipt_mismatch",
      (s) => { s.messages = s.messages.filter((m) => m.decisionId !== decisions.trial.id); }],
    ["missing original event", "card_receipt_mismatch",
      (s) => { s.events = s.events.filter((e) => !e.id.includes(":card:")); }],
    ["card event copied across projects", "card_receipt_mismatch",
      (s) => { s.events.find((e) => e.id.includes(":card:")).projectId = "foreign"; }],
    ["duplicate original inbound receipt", "card_receipt_mismatch", (s) => {
      s.messages.push({ ...s.messages.find((m) => m.direction === "inbound"), id: randomUUID() });
    }],
  ];
  for (const [label, reason, mutate] of negatives) {
    await t.test(label, async () => {
      await f.claimed.transact((state) => {
        for (const key of ["decisions", "events", "messages", "projects"])
          state[key] = structuredClone(original[key]);
        mutate(state);
      });
      await assertReadOnly(() =>
        assert.deepEqual(inspect(), { status: "refused", reason }));
    });
  }
  await t.test("group, bare IDs, and cloned Store cannot qualify", () => assertReadOnly(() => {
    assert.deepEqual(inspect({ request: {
      ...request, audience: { chatType: "group", chatId },
    } }), { status: "refused", reason: "private_audience_required" });
    assert.deepEqual(inspect({ request: {
      ...request, audience: { chatType: "p2p", chatId },
    } }), { status: "refused", reason: "private_audience_required" });
    assert.deepEqual(inspect({ request: {
      ...request, trial: decisions.trial.id, isolatedLogin: decisions.isolatedLogin.id,
    } }), { status: "refused", reason: "invalid_request" });
    assert.deepEqual(inspect({ store: { ...f.live.store } }), {
      status: "refused", reason: "main_unavailable",
    });
  }));
  assert.deepEqual(declarations(f), []);
  assert.deepEqual(routeRequests(f), []);
  assert.deepEqual(await f.trace(), []);
});

async function checkOriginalOwnerLedger(t, mode) {
  const lost = mode === "lost";
  const held = mode === "held" ? deferred() : null;
  const fixtureReply = (i) => ({ code: 0, data: { message_id: "fixture-receipt-" + (i + 1) } });
  if (held) t.after(() => held.resolve(fixtureReply(1)));
  const ownerTerminalState = { connected: false };
  const f = await setup(t, { preflightOnly: true, restrictedFixture: mode, ownerTerminalState,
    exitBeforeLogin: mode === "withdrawn-after-close",
    sdkReply: held ? (i) => i === 1 ? held.promise : Promise.resolve(fixtureReply(i)) : undefined });

  const { publish, project, privateChatId } = ownerDecisionFixture(f);
  await publish();
  const from = (live) => ({ runtime: live.runtime, store: live.store, service: live.runtime.contextJournal.service });
  const selection = { projectId: project.id };
  const candidate = resolveOwnerPilotApproval({ ...from(f.live), selection });
  assert.equal(candidate.status, "matched");
  const { approvalId } = candidate;
  const profiles = createManagedCodexRestricted170PilotProfiles({ records: [profileRecord({
    providerVersion: restricted.providerVersion, modelId: restricted.modelId,
    authMethodId: restricted.authMethodId, executableIdentity: restricted.executableIdentity,
  })] });
  const scope = { projectId: project.id, channelId: candidate.channelId, agentId: "owner" };
  const record = { ...f.approval, approvalId, decisionRef: approvalId, scope, sourceAudience: { externalChatId: privateChatId, chatType: "p2p" } };
  const request = { profiles, approvedRecords: [record], approvalId, authorizationVersion: 1 };
  for (const patch of [{ approvalId: randomUUID() }, { approvalRevision: 2 }, { decisionRef: "summary" }]) {
    const other = { ...record, ...patch };
    assert.throws(() => f.claimed.attachAuthority({ ...request, approvalId: other.approvalId,
      approvedRecords: [other] }), { code: "atomic_managed_unavailable" });
  }
  await assert.rejects(f.claimed.attachAuthority(request), { code: "owner_terminal_unavailable" });
  assert.equal(f.live.store.snapshot().ownerPilotLedger, undefined);
  ownerTerminalState.connected = true;
  const original = await f.claimed.attachAuthority(request);
  assert.equal(await f.claimed.attachAuthority(request), original);
  const anchor = f.live.store.snapshot().ownerPilotLedger;
  assert.equal(anchor.approvalId, approvalId);
  assert.match(anchor.ledgerFileId, /^[a-f0-9]{64}$/);
  assert.throws(() => createManagedRuntimeRoute({ runtime: f.live.runtime, service: f.service, ...original }),
    { code: "activation_unconfirmed" });
  assert.equal(f.live.store.snapshot().managedRuntimeRoutes, undefined);
  const panel = () => f.handlers.get("inspect-owner-pilot")(selection);
  assert.deepEqual((await panel()).ledger, { status: "unknown" });
  let expected = { status: "unknown" };
  await t.test("restricted fork charges its actual mocked writes and stops", async (sub) => {
    try { await fsPromises.access(restricted.executableIdentity.realpath); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      sub.skip("reviewed read-only image detached");
      return;
    }
    const source = createManagedInteractiveAuthSource({ ...original, service: f.rawService,
      owner: f.fixtureOwner, domain: f.domain,
      accountPredicate: { userIdSha256: createHash("sha256").update("synthetic-user").digest("hex"),
        workspaceId: "synthetic-workspace", backendOrigin: "https://fixture.invalid", planType: "pro" },
      startupInputs: { sourceCommit: restricted.buildSourceCommit, stableAdministratorInputs: true,
        independentConfigServer: "absent" },
      onChallenge() { writeFileSync(f.restrictedTrace + ".verified", "synthetic"); },
    });
    await claimContextInteractiveAuthService(f.rawService).declare(source);
    const inputs = () => f.handlers.get("owner-pilot-input")(selection);
    const end = () => f.handlers.get("end-owner-pilot-input")(selection);
    const audience = { chatId: privateChatId, chatType: "p2p" };
    await f.ingress("ordinary-before-start", "existing private history", audience);
    ownerTerminalState.connected = false;
    await assert.rejects(startAtomicOwnerPilotInputs({ ...from(f.live), pilot: { ...original, source } }),
      { code: "owner_terminal_unavailable" });
    assert.equal((await inputs()).state, "inactive");
    assert.equal(f.live.store.snapshot().managedRuntimeRoutes, undefined);
    ownerTerminalState.connected = true;
    const enabled = await startAtomicOwnerPilotInputs({ ...from(f.live), pilot: { ...original, source } });
    assert.equal(enabled.state, "enabled", JSON.stringify(enabled));
    const activeRoute = () => f.live.store.snapshot().managedRuntimeRoutes.activations[0];
    const rows = () => activeRoute().sources;
    await assert.rejects(f.service.control("managedDispatch", {
      enrollmentId: activeRoute().enrollmentId, authorizationVersion: 1,
      sourceKey: "not-selected", actorId: record.actorId, body: "direct", references: [],
      target: { ownerId: record.actorId, endpointId: record.endpoint.endpointId },
    }));
    assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n, 0);
    await f.ingress("ordinary-during", "ordinary message", audience);
    await f.ingress("wrong-marker", "/cingcing-pilot bogus\nnot a trial", audience);
    assert.deepEqual(rows(), []);
    if (mode === "withdrawn-after-close") {
      const slot = await inputs();
      await f.ingress("first-only", slot.prefix + "\noriginal input", audience);
      await eventually(() => f.sql.prepare("SELECT state FROM managed_launches").get()?.state,
        state => state === "stopped", "pre-login process cleanup");
      assert.equal(f.sql.prepare("SELECT code FROM managed_dispatches").get().code, "store_unavailable");
      const closeReceipt = await end();
      assert.equal(closeReceipt.state, "ended");
      const core = f.live.store.snapshot();
      const ledger = () => Object.fromEntries([
        "managed_enrollments", "managed_enrollment_lifecycle", "managed_launches", "managed_processes",
        "managed_dispatches", "managed_send_targets", "managed_dispatch_targets", "managed_restricted_logins",
        "managed_workspace_reservations", "managed_turns", "managed_receipts", "managed_deliveries",
      ].map(table => [table, f.sql.prepare("SELECT * FROM " + table).all()]));
      const before = ledger();
      assert.equal(before.managed_restricted_logins.length, 0);
      assert.equal(before.managed_turns.length, 0);
      assert.equal(before.managed_enrollment_lifecycle[0].state, "revoked");
      assert.equal(core.managedRuntimeRoutes.activations[0].code, "closed");
      await original.relay.retireApproval({ approvalId, reason: "revoked" });
      assert.deepEqual(f.live.store.snapshot(), core);
      assert.deepEqual(ledger(), before);
      assert.deepEqual(await end(), closeReceipt);
      return;
    }
    for (const [i, sourceKey] of (lost ? ["owner-input-one"] : ["owner-input-one", "owner-input-two"]).entries()) {
      const slot = await eventually(inputs, (value) => value.state === "ready", "next owner input");
      assert.equal(slot.round, i + 1);
      if (i === 0) {
        await f.ingress("wrong-actor", slot.prefix + "\nforeign", audience, { actorId: "other-owner" });
        await f.ingress("wrong-chat", slot.prefix + "\nforeign", { chatId: "other-chat", chatType: "p2p" });
        assert.equal((await inputs()).prefix, slot.prefix);
        await f.ingress("ordinary-before-start", slot.prefix + "\nchanged ordinary", audience);
        assert.equal((await inputs()).prefix, slot.prefix);
      }
      const body = "  current " + sourceKey + "  ";
      const marked = slot.prefix + "\n" + body;
      await f.ingress(sourceKey, marked, audience);
      const admitted = rows().find((row) => row.sourceKey === sourceKey);
      assert.equal(admitted?.state, "admitted", JSON.stringify(rows()));
      await f.ingress(sourceKey, marked, audience, { eventId: "transport-redelivery-" + i });
      await f.ingress(sourceKey + "-reused-marker", marked, audience);
      const result = await eventually(() => f.service.control("managedStatus", { dispatchId: admitted.dispatchId }),
        (row) => ["completed", "blocked", "uncertain", "failed"].includes(row.state), "restricted receipt");
      assert.equal(result.state, lost ? "uncertain" : "completed", JSON.stringify(result));
      if (!lost) {
        if (held && i === 1) {
          await eventually(() => f.sdkCalls.length, (n) => n === 2, "final Feishu send entered");
          let ended = false;
          const ending = end().then((v) => { ended = true; return v; });
          try {
            await eventually(() => activeRoute().state, (state) => state === "blocked", "scoped stop");
            assert.equal(ended, false);
            await f.ingress("ordinary-while-ending", "ordinary during stop", audience);
          } finally { held.resolve(fixtureReply(i)); }
          assert.deepEqual(await ending, { state: "ended", ownerConnected: true });
        }
        const [row] = await eventually(() => f.rows().filter((r) => r.source_key === sourceKey),
          (r) => r[0]?.state === "sent", "original Feishu receipt");
        assert.equal(row.external_message_id, "fixture-receipt-" + (i + 1));
        assert.equal(row.dispatch, admitted.dispatchId);
        assert.equal(f.sdkCalls[i].input.data.receive_id, privateChatId);
        assert.equal(f.sdkCalls[i].input.params.receive_id_type, "chat_id");
        assert.equal(f.sql.prepare("SELECT body FROM messages WHERE source_key=?").get(sourceKey).body, body);
      }
    }
    const inputsEvidence = rows().map((source) => {
      const delivery = f.rows().find((r) => r.dispatch === source.dispatchId);
      return { sourceKey: source.sourceKey, dispatchId: source.dispatchId,
        receiptId: delivery?.receipt_id ?? null, externalMessageId: delivery?.external_message_id ?? null };
    });
    expected = { status: "observed", loginIntents: 1, submissions: lost ? 1 : 2, inputs: inputsEvidence,
      acceptedReceipts: lost ? 0 : 2, terminalReceipts: lost ? 0 : 2 };
    assert.deepEqual((await panel()).ledger, expected);
    assert.equal(rows().length, expected.submissions);
    assert.equal(f.counts.sends, lost ? 0 : 2);
    const finalState = held ? "ended" : lost ? "awaiting_receipt" : "delivered";
    await eventually(inputs, (value) => value.state === finalState, "confirmed source state");
    assert.deepEqual(await end(), { state: "ended", ownerConnected: true });
    await f.ingress("owner-input-one", "replayed with changed text", audience);
    assert.deepEqual((await panel()).ledger, expected);
  });
  if (mode === "withdrawn-after-close") return;
  await f.ingress("ordinary-after-stop", "ordinary", { chatId: privateChatId, chatType: "p2p" });
  assert.equal(f.counts.models, expected.status === "observed" ? (held ? 4 : 3) : 1);
  await f.handle.close();
  if (expected.status === "observed") {
    const offline = readManagedMigrationPreflight({
      corePath: await realpath(f.live.store.file),
      sqlitePath: await realpath(join(f.domain.actualRoot, "conversations.sqlite")),
      scope, maxRows: 4096,
    });
    assert.deepEqual(offline.sources.map((r) => r.dispatchId), expected.inputs.map((r) => r.dispatchId));
    assert.deepEqual(offline.receipts.map((r) => r.externalMessageId),
      expected.inputs.filter((r) => r.receiptId).map((r) => r.externalMessageId));
  }
  const reopened = await f.restart();
  if (expected.status === "observed") {
    const before = f.counts.models;
    await f.ingress("owner-input-one", "replay after restart", { chatId: privateChatId, chatType: "p2p" });
    assert.equal(f.counts.models, before);
    await f.ingress("restart-ordinary", "new ordinary", { chatId: privateChatId, chatType: "p2p" });
    assert.equal(f.counts.models, before + 1);
  }
  const keyAfter = resolveOwnerPilotApproval({ ...from(reopened), selection });
  assert.equal(keyAfter.approvalId, approvalId);
  assert.deepEqual(keyAfter.anchor, anchor);
  assert.deepEqual((await panel()).ledger, expected);
  assert.throws(() => claimAtomicManagedComposition(from(reopened)).attachAuthority(request),
    { code: "atomic_managed_unavailable" });
  const dbPath = join(f.domain.actualRoot, "conversations.sqlite");
  await f.closeCurrent();
  await fsPromises.rename(dbPath, dbPath + ".original");
  for (const mode of ["copied original", "new database"]) {
    if (mode === "copied original") await fsPromises.copyFile(dbPath + ".original", dbPath);
    const replacement = await f.restart();
    assert.deepEqual((await panel()).ledger, { status: "unknown" }, mode);
    assert.throws(() => claimAtomicManagedComposition(from(replacement)).attachAuthority(request),
      { code: "atomic_managed_unavailable" });
    await f.closeCurrent();
    await fsPromises.unlink(dbPath);
  }
}
for (const mode of ["completed", "lost", "held", "withdrawn-after-close"])
  test("owner approval binds once across restart with " + mode + " receipts",
    (t) => checkOriginalOwnerLedger(t, mode));

const loginStartupOutcomes = {
  fail: "auth_login_start_transport_lost",
  "reject-late": "auth_login_start_rpc_rejected",
  400: "auth_login_start_http_4xx",
  403: "auth_login_start_http_403",
  404: "auth_login_start_device_unavailable",
  429: "auth_login_start_http_429",
  503: "auth_login_start_http_5xx",
  timeout: "auth_login_start_rpc_timeout",
  "write-unknown": "auth_login_start_write_unknown",
  "reply-invalid": "auth_login_start_reply_invalid",
  "challenge-invalid": "auth_login_start_challenge_invalid",
  "account-read": "auth_account_read_rpc_rejected",
  "foreign-binding": "auth_login_start_http_403",
};

async function checkIndependentOwnerThread(t, scenario, { nativeLoginBoundary = false } = {}) {
  const ownerTerminalState = { connected: false };
  const stopReceipt = deferred();
  const firstSend = deferred();
  let heldSendIndex;
  const renewal = scenario.startsWith("prelogin-successor-renew");
  const loseReceipt = scenario === "prelogin-successor-renew-lost-receipt";
  const repeatOpen = scenario === "prelogin-successor-renew-repeat-open";
  const independent = scenario.startsWith("prelogin-successor-renew-independent");
  const lateEnd = scenario.endsWith("independent-late");
  const cardCollision = scenario.endsWith("independent-card-collision");
  const dbCollision = scenario.endsWith("independent-db-collision");
  const withheldRenewal = scenario.endsWith("independent-recover-withheld");
  const refusedRenewal = scenario.endsWith("independent-recover-refused");
  const issuerFailure = refusedRenewal || withheldRenewal;
  const wrongIsolatedAccount = scenario.endsWith("independent-recover-wrong-isolated");
  const ownerChangedBeforeLogin = scenario.endsWith("independent-recover-changed-before-login");
  const ownerChangedBeforeThread = scenario.endsWith("independent-recover-changed-before-thread");
  const ownerChangedBeforeSecond = scenario.endsWith("independent-recover-changed-before-second");
  const partialRecovery = scenario.endsWith("independent-recover-partial");
  const renewIndependent = partialRecovery || ownerChangedBeforeSecond || ownerChangedBeforeLogin || ownerChangedBeforeThread || wrongIsolatedAccount || issuerFailure || scenario.endsWith("independent-recover");
  const startupFailure = renewIndependent ? "fail" : scenario.split("independent-login-")[1];
  const loginDeadline = startupFailure === "deadline";
  const afterOpen = independent || repeatOpen || scenario === "prelogin-successor-renew-after-open";
  const loseRenewedLogin = scenario === "prelogin-successor-renew-lost-login";
  const fixtureReceipt = i => ({code: 0, data: {message_id: "fixture-receipt-" + (i + 1)}});
  t.after(() => firstSend.resolve(fixtureReceipt(heldSendIndex ?? 0)));
  const f = await setup(t, { preflightOnly: true, restrictedFixture: "observed", ownerTerminalState, nativeLoginBoundary, nativeThreadOpen: scenario === "native-open" || scenario === "wire-lab",
    admissionReceiptLost: scenario === "panel-reconnect",
    wireLab: scenario === "wire-lab" ? process.env.CINGCING_TEST_WIRE_LAB : undefined,
    sdkReply: scenario === "wire-lab" ? async (_index, input) => {
      const port = Number(process.env.CINGCING_TEST_WIRE_PORT);
      assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
      const reply = await fetch(`http://127.0.0.1:${port}/synthetic-feishu/messages`, {
        method:"POST", body:JSON.stringify(input), redirect:"error", signal:AbortSignal.timeout(3000),
      });
      assert.equal(reply.status, 200);
      return reply.json();
    } : scenario === "prelogin-successor-native" || independent || loseReceipt ? i => {
      if (i !== heldSendIndex) return Promise.resolve(fixtureReceipt(i));
      if (startupFailure)
        return Promise.resolve(startupFailure === "reject-late" ? {code:0,data:{}} : fixtureReceipt(i));
      return loseReceipt ? Promise.resolve({code:0,data:{}}) : firstSend.promise;
    } : undefined,
    exitBeforeLogin: scenario.startsWith("prelogin-"),
    holdSecondSubmit: scenario === "prelogin-successor-native",
    loseNativeBoundaryReply: scenario === "charged-login" ? "account/login/start" : scenario === "charged-turn" ? "turn/start" : undefined,
    onOwnerStopReceipt: ["fresh", "wire-lab"].includes(scenario) ? stopReceipt.resolve : undefined });
  const { publish, project, privateChatId, decisions } = ownerDecisionFixture(f);
  if (independent) decisions.independent = {
    id:"20b76786-523f-4b73-80a4-6a328ad97182", version:1, choice:"approve_independent_two_turns",
    options:["approve_independent_two_turns","offline_only"].map(id=>({id,label:id})),
  };
  await publish();
  const selection = { projectId: project.id };
  const start = (input = selection) => f.handlers.get("start-owner-pilot")(input);
  const status = () => f.handlers.get("owner-pilot-input")(selection);
  const threadId = scenario === "collision" ? restrictedFixtureThreadId : randomUUID();
  const anchor = { version: 1, worktreeId: project.worktreeId, workspacePath: project.workspacePath,
    harness: "codex", providerId: threadId, providerKey: "session_id",
    transcriptPath: join(f.workspace, threadId + ".jsonl") };
  const calls = [];
  const identity = "2".repeat(64);
  const witness = {
    userIdSha256: createHash("sha256").update("synthetic-user").digest("hex"),
    workspaceId: "synthetic-workspace", backendOrigin: "https://fixture.invalid", planType: "pro",
  };
  const check = (exe, args, action) => {
    assert.equal(exe, "/usr/bin/python3");
    assert.ok(args[0].endsWith("/owner-codex-account-probe.py"));
    assert.deepEqual(args.slice(1, 4), [action, threadId, project.workspacePath]);
    calls.push(action);
  };
  let onObserve = async () => witness;
  t.mock.method(childProcess, "execFileSync", (exe, args) => {
    check(exe, args, "inspect");
    return JSON.stringify({ identity });
  });
  t.mock.method(childProcess, "execFile", (exe, args, opts, callback) => {
    const selecting = args[1] === "select";
    check(exe, args, selecting ? "select" : "observe");
    queueMicrotask(() => onObserve().then((value) =>
      callback(null, JSON.stringify({ identity, witness: value ?? witness,
        ...(selecting && {display:{email:"owner@fixture.invalid",workspaceName:"Synthetic selected workspace"}}) })), callback));
  });
  await assert.rejects(start({ ...selection, threadId }), { code: "atomic_managed_unavailable" });
  await assert.rejects(start(), { code: "owner_session_unavailable" });
  await f.claimed.transact((s) => {
    s.projects[0].nativeSessions = { owner: { terminalHandle: project.terminalHandle, anchor } };
  });
  if (scenario.startsWith("bind-")) {
    const paired = (stage, code) => ({
      code, message: `Owner Codex account observation unavailable (${stage}/${code})`,
    });
    const mutateApproval = async () => f.claimed.transact((s) => {
      s.decisions.find((d) => d.id === decisions.trial.id).status = "superseded";
    });
    if (scenario === "bind-approval-before") {
      await mutateApproval();
      await assert.rejects(start(), paired("before", "OWNER_ACCOUNT_APPROVAL_CHANGED"));
      assert.deepEqual(calls, []);
      return;
    }
    if (scenario === "bind-session-before") {
      await f.claimed.transact((s) => { delete s.projects[0].nativeSessions; });
      await assert.rejects(start(), { code: "owner_session_unavailable" });
      assert.deepEqual(calls, []);
      return;
    }
    if (scenario === "bind-feishu-before") {
      const connections = f.live.runtime.connections;
      const connection = connections.get(project.id);
      connections.delete(project.id);
      try {
        await assert.rejects(start(), {
          code: "pilot_feishu_unavailable", message: "试运行项目的飞书私聊连接不可用。",
        });
      } finally { connections.set(project.id, connection); }
      assert.deepEqual(calls, []);
      return;
    }
    if (scenario === "bind-feishu-after") {
      const previous = f.live.runtime.connections.get(project.id);
      onObserve = async () => {
        await f.live.runtime.connectNow(project.id);
        assert.notEqual(f.live.runtime.connections.get(project.id), previous);
      };
      await assert.rejects(start(), paired("after", "OWNER_ACCOUNT_FEISHU_CHANGED"));
    } else if (scenario === "bind-approval-after") {
      onObserve = mutateApproval;
      await assert.rejects(start(), paired("after", "OWNER_ACCOUNT_APPROVAL_CHANGED"));
    } else if (scenario === "bind-session-after") {
      onObserve = async () => f.claimed.transact((s) => {
        s.projects[0].nativeSessions.owner.anchor.providerId = randomUUID();
      });
      await assert.rejects(start(), paired("after", "OWNER_ACCOUNT_SESSION_CHANGED"));
    } else {
      const reconnectBefore = f.live.runtime.connections.get(project.id);
      await f.live.runtime.connectNow(project.id);
      assert.notEqual(f.live.runtime.connections.get(project.id), reconnectBefore);
      await f.claimed.transact((s) => {
        s.projects.push({ ...structuredClone(s.projects[0]), id: "unrelated-project",
          appId: "UNRELATED-APP", terminalHandle: "unrelated-terminal" });
      });
      onObserve = async () => {
        await f.claimed.transact((s) => {
          s.projects.find(p => p.id === "unrelated-project").status = "paused";
        });
        return {}; // The observer validates this only after the real binding check.
      };
      await assert.rejects(start(), paired("observe", "OWNER_ACCOUNT_OBSERVATION_INVALID"));
    }
    assert.deepEqual(calls, ["inspect", "observe", "inspect"]);
    assert.deepEqual(await status(), { state: "inactive" });
    assert.deepEqual(declarations(f), []);
    assert.equal(f.live.store.snapshot().ownerPilotLedger, undefined);
    return;
  }
  const conn = f.live.runtime.connections.get(project.id);
  f.live.runtime.connections.set(project.id, { ...conn });
  try {
    await assert.rejects(start(), { code: "pilot_feishu_unavailable" });
  } finally { f.live.runtime.connections.set(project.id, conn); }
  assert.deepEqual(calls, []);
  onObserve = async () => {
    for (const id of [randomUUID(), threadId]) await f.claimed.transact((s) => {
      s.projects[0].nativeSessions.owner.anchor.providerId = id;
    });
  };
  await assert.rejects(start(), { code: "OWNER_ACCOUNT_SESSION_CHANGED" });
  assert.equal(f.live.store.snapshot().ownerPilotLedger, undefined);
  assert.deepEqual(declarations(f), []);
  assert.deepEqual(await f.trace(), []);
  onObserve = async () => {};
  calls.length = 0;
  try { await fsPromises.access(restricted.executableIdentity.realpath); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip("reviewed v5 image detached; negative checks ran");
    return;
  }
  await f.ingress("observed-ordinary", "ordinary private input", { chatId: privateChatId, chatType: "p2p" });
  const ordinary = f.live.store.snapshot().deliveries.find((d) => d.source?.messageId === "observed-ordinary");
  assert.equal(ordinary.target.terminalHandle, project.terminalHandle);
  assert.equal(ordinary.status, "blocked");
  assert.equal(ordinary.errorCode, "terminal_binding_missing");
  const ordinaryCalls = f.counts.models;
  const priorSends = f.sdkCalls.length;
  await f.claimed.transact((s) => {
    if (scenario === "panel-reconnect") s.settings.dndUntil = Date.now() + 60000;
    for (const status of ["queued", "uncertain"])
      s.deliveries.push({ id: "existing-" + status, projectId: project.id, kind: "message", status,
        source: { messageId: "historical-" + status }, text: "existing ordinary input" });
    s.messages.push({ id: "prior-owner-receipt", projectId: project.id, direction: "outbound",
      status: "sent", kind: "message", externalId: "original-external-id" });
  });
  const before = f.live.store.snapshot();
  const oldBinding = before.projects.find((p) => p.id === project.id);
  const priorTerminalReads = ownerTerminalState.reads ?? 0;
  const [first, concurrent] = await Promise.all([start(), start()]);
  assert.equal(first.state, "enabled");
  assert.deepEqual(first, concurrent);
  assert.deepEqual(calls, ["inspect", "observe", "inspect", "inspect"]);
  const slot = await status();
  assert.equal(slot.ordinaryReplyTarget, "original-owner");
  await f.ingress("foreign", slot.prefix + "\nwrong actor", { chatId: privateChatId, chatType: "p2p" }, { actorId: "foreign" });
  assert.deepEqual((await status()).prefix, slot.prefix);
  assert.deepEqual(await f.live.runtime.incoming(project.id, {
    actorId: project.ownerId, senderType: "user", source: "feishu", chatId: privateChatId, chatType: "p2p",
    eventId: "unproved", messageId: "unproved", text: slot.prefix + "\nno original callback",
  }), { status: "ignored" });
  assert.equal((await status()).prefix, slot.prefix);
  const body = "only the selected prompt";
  await f.ingress("observed-T1", slot.prefix + "\n" + body, { chatId: privateChatId, chatType: "p2p" });
  if (scenario === "charged-login" || scenario === "charged-turn") {
    const submit = scenario === "charged-turn";
    if (submit) {
      await eventually(status, v => v.state === "login", "synthetic device challenge");
      writeFileSync(f.restrictedTrace + ".verified", "synthetic owner completion");
    }
    const spent = () => ({
      logins: f.sql.prepare("SELECT count(*) n FROM managed_restricted_logins WHERE launch IS NOT NULL").get().n,
      writes: f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n,
      terminal: f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE terminal_receipt IS NOT NULL").get().n,
      outbox: f.sql.prepare("SELECT count(*) n FROM managed_outbox").get().n,
      dispatches: f.sql.prepare("SELECT source_key FROM managed_dispatches").all().map(r => r.source_key),
    });
    const dispatch = () => f.sql.prepare("SELECT id FROM managed_dispatches").get()?.id;
    await eventually(async () => dispatch() && f.service.control("managedStatus", {dispatchId:dispatch()}),
      v => v?.state === (submit ? "uncertain" : "blocked"), "unknown provider reply");
    const before = spent();
    assert.deepEqual(before, {logins:1, writes:submit ? 1 : 0, terminal:0, outbox:0, dispatches:["observed-T1"]});
    const operator = async () => (await f.handlers.get("inspect-owner-pilot")(selection)).ledger;
    const charged = await operator();
    assert.equal(charged.status,"observed");
    assert.equal(charged.loginIntents,1);
    assert.equal(charged.submissions,submit ? 1 : 0);
    assert.equal(charged.acceptedReceipts,0);
    assert.equal(charged.terminalReceipts,0);
    assert.deepEqual(charged.inputs.map(row=>[row.sourceKey,row.receiptId,row.externalMessageId]),submit ? [["observed-T1",null,null]] : []);
    assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state, "ended");
    await f.closeCurrent();
    const reopened = await f.restart({successor:true});
    if (!reopened.runtime.contextJournal?.service)
      await f.handlers.get("context-service")({nodeExecutable:process.execPath, projectIds:[selection.projectId]});
    await assert.rejects(f.handlers.get("prepare-owner-pilot-successor")(selection));
    await f.ingress("observed-T1",slot.prefix+"\n"+body,{chatId:privateChatId,chatType:"p2p"});
    assert.deepEqual(spent(),before);
    assert.deepEqual(await operator(),charged);
    assert.equal(f.sdkCalls.length,priorSends);
    const rpc=(await readFile(f.restrictedTrace,"utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(rpc.filter(r=>r.method==="account/login/start").length,1);
    assert.equal(rpc.filter(r=>r.method==="turn/start").length,submit ? 1 : 0);
    return;
  }
  if (scenario.startsWith("prelogin-")) {
    const dispatch = () => f.sql.prepare("SELECT id,enrollment,source_key,task,message,code,launch,session,generation,epoch FROM managed_dispatches").all();
    const counts = () => Object.fromEntries(["managed_enrollments", "managed_launches", "managed_processes",
      "managed_restricted_logins", "managed_turns", "managed_receipts", "managed_outbox"].map(table =>
      [table, f.sql.prepare("SELECT count(*) AS n FROM "+table).get().n]));
    const expected = { managed_enrollments:1, managed_launches:1, managed_processes:2, managed_restricted_logins:0,
      managed_turns:0, managed_receipts:0, managed_outbox:0 };
    await eventually(() => f.sql.prepare("SELECT state FROM managed_launches").get()?.state,
      state => state === "stopped", "physical cleanup");
    const path = join(f.domain.actualRoot, "conversations.sqlite");
    const physical = await fsPromises.stat(path, {bigint:true});
    const originalAnchor = f.live.store.snapshot().ownerPilotLedger;
    const trace = async () => (await fsPromises.readFile(f.restrictedTrace, "utf8")).trim().split("\n").map(line => JSON.parse(line).method);
    assert.deepEqual(await trace(), ["initialize"]);
    const [d] = dispatch();
    assert.equal(d.code,"store_unavailable");
    assert.ok([d.launch, d.session, d.generation, d.epoch].every(x=>x===null));
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM managed_processes WHERE exit_receipt IS NOT NULL").get().n, 2);
    assert.deepEqual(counts(),expected);
    if (scenario === "prelogin-successor-native") {
      const {ledger} = await f.handlers.get("inspect-owner-pilot")(selection);
      assert.deepEqual(ledger,{status:"observed",loginIntents:0,submissions:0,acceptedReceipts:0,terminalReceipts:0,inputs:[]});
      await assert.rejects(f.handlers.get("prepare-owner-pilot-successor")(selection),{code:"atomic_managed_unavailable"});
    }
    const retained = () => { assert.deepEqual(dispatch(),[d]); assert.deepEqual(counts(),expected); };
    assert.equal((await status()).state, "trial_stopped");
    assert.deepEqual(await start(), {state:"enabled"});
    assert.equal((await f.service.control("managedReconcile",{dispatchId:d.id})).state,"blocked");
    await f.ingress("observed-T1", slot.prefix+"\n"+body, {chatId:privateChatId,chatType:"p2p"});
    await f.ingress("different-source", slot.prefix+"\n"+body, {chatId:privateChatId,chatType:"p2p"});
    retained();
    assert.equal((await status()).state, "trial_stopped");
    assert.equal(f.sdkCalls.length,priorSends);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM managed_enrollment_lifecycle").get().n,0);
    if (scenario !== "prelogin-unload")
      assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state,"ended");
    const lifecycle = () => f.sql.prepare("SELECT enrollment,state FROM managed_enrollment_lifecycle").get();
    await f.closeCurrent();
    assert.equal(lifecycle().enrollment,d.enrollment);
    assert.equal(lifecycle().state,"revoked");
    if (scenario === "prelogin-successor") {
      const copy = path + ".accounting-test";
      await fsPromises.copyFile(path, copy);
      const db = new DatabaseSync(copy);
      try {
        const clean = inspectZeroSubmission(db, project.id);
        assert.equal(clean.dispatchId, d.id);
        assert.throws(
          () =>
            db.exec("UPDATE managed_send_targets SET target_digest='mismatch'"),
          /immutable send target/,
        );
        for (const sql of [
          "UPDATE managed_dispatches SET code='submission_unknown'",
          "UPDATE managed_launches SET stop_receipt=NULL",
          "UPDATE managed_processes SET exit_receipt=NULL WHERE role='probe'",
          "DELETE FROM managed_processes WHERE role='app-server'",
          "INSERT INTO managed_workspace_reservations SELECT workspace,id FROM managed_launches",
          "INSERT INTO managed_restricted_logins SELECT enrollment,id FROM managed_launches",
          "DELETE FROM managed_enrollment_lifecycle",
          "DELETE FROM managed_dispatch_targets",
          "UPDATE messages SET body=body||'changed' WHERE id IN (SELECT message FROM managed_dispatches)",
        ]) {
          db.exec("SAVEPOINT bad");
          try {
            db.exec(sql);
            assert.throws(
              () => inspectZeroSubmission(db, project.id),
              { code: "activation_unconfirmed" },
              sql,
            );
          } finally {
            db.exec("ROLLBACK TO bad; RELEASE bad");
          }
        }
      } finally {
        db.close();
        await fsPromises.unlink(copy);
      }
    }
    const successor = await f.restart({successor:scenario.startsWith("prelogin-successor"),dropLogin:renewal});
    const reopened = await fsPromises.stat(path, {bigint:true});
    assert.equal(reopened.dev,physical.dev);
    assert.equal(reopened.ino,physical.ino);
    assert.deepEqual(successor.store.snapshot().ownerPilotLedger,originalAnchor);
    await assert.rejects(start(), {code:"atomic_managed_unavailable"});
    assert.deepEqual(await status(),{state:"inactive"});
    assert.equal(lifecycle().state,"revoked");
    assert.deepEqual(await trace(), ["initialize"]);
    retained();
    if (scenario === "prelogin-successor") {
      const prepare = () => f.handlers.get("prepare-owner-pilot-successor")(selection);
      const stale = await prepare();
      const now = performance.now.bind(performance);
      const advance = t.mock.method(performance,"now",()=>now()+125000);
      let fresh;
      try {
        await f.ingress("expired-successor",stale.command+"\nexpired",{chatId:privateChatId,chatType:"p2p"});
        retained();
        fresh=await prepare();
      } finally { advance.mock.restore(); }
      assert.notEqual(fresh.command,stale.command);
      assert.equal(fresh.state,"ready");
      assert.equal(fresh.predecessorDispatchId,d.id);
      assert.equal(fresh.maximumNewInputs,2);
      retained();
      const text=fresh.command+"\nnew first";
      await assert.rejects(f.handlers.get("prepare-owner-pilot-successor")({...selection,actorId:project.ownerId}));
      const dto={actorId:project.ownerId,senderType:"user",source:"feishu",chatId:privateChatId,chatType:"p2p",
        eventId:"dto-event", messageId:"dto-message",text};
      assert.deepEqual(await successor.runtime.incoming(project.id,dto),{status:"ignored"});
      await f.ingress("wrong-chat-successor",text,{chatId:"unrelated-chat",chatType:"p2p"});
      await f.ingress("group-successor",text,{chatId:privateChatId,chatType:"group"});
      await f.ingress("foreign-successor",text,{chatId:privateChatId,chatType:"p2p"},{actorId:"foreign"});
      retained();
      await f.ingress("observed-T1",text,{chatId:privateChatId,chatType:"p2p"});
      retained();
      await f.ingress("successor-one",text,{chatId:privateChatId,chatType:"p2p"});
      const login=await eventually(status,v=>v.state==="login","successor login");
      assert.ok(login.userCode);
      writeFileSync(f.restrictedTrace+".verified","synthetic");
      const next=await eventually(status,v=>v.state==="ready"&&v.round===2,"successor first real sender receipt");
      await f.ingress("successor-one",text,{chatId:privateChatId,chatType:"p2p"});
      await f.ingress("successor-old-marker",text,{chatId:privateChatId,chatType:"p2p"});
      assert.equal(dispatch().length,2);
      await f.ingress("successor-two",next.prefix+"\nnew second",{chatId:privateChatId,chatType:"p2p"});
      await eventually(status,v=>v.state==="delivered"&&v.sent===2,"second sender receipt");
      await f.ingress("successor-third",next.prefix+"\nthird",{chatId:privateChatId,chatType:"p2p"});
      assert.deepEqual(dispatch()[0],d);
      assert.equal(dispatch().length,3);
      assert.equal(counts().managed_turns,2);
      assert.equal(counts().managed_restricted_logins,1);
      assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_deliveries WHERE state='sent' AND external_message_id IS NOT NULL").get().n,2);
      assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_owner_successor_operations").get().n,1);
      const inspection=await f.handlers.get("inspect-owner-pilot")(selection);
      assert.equal(inspection.ledger.loginIntents,1);
      assert.equal(inspection.ledger.submissions,2);
      assert.equal(inspection.ledger.acceptedReceipts,2);
      assert.equal(inspection.ledger.terminalReceipts,2);
      assert.deepEqual(inspection.ledger.inputs.map(i=>i.sourceKey),["successor-one","successor-two"]);
      assert.equal(inspection.successor.status,"observed");
      assert.equal(inspection.successor.loginIntents,1);
      assert.equal(inspection.successor.submissions,2);
      await assertSharedSuccessorBudget(f.sql, path+".combined-budget");
      assert.equal(inspection.successor.predecessorDispatchId,d.id);
      assert.deepEqual(inspection.successor.inputs.map(i=>i.sourceKey),["successor-one","successor-two"]);
      assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state,"ended");
      await f.closeCurrent();
      const offline = readManagedMigrationPreflight({
        corePath:await realpath(successor.store.file), sqlitePath:await realpath(path),
        scope:successor.store.snapshot().managedRuntimeRoutes.activations[1].scope, maxRows:4096,
      });
      assert.deepEqual(offline.receipts.map(row=>row.externalMessageId),
        inspection.ledger.inputs.map(row=>row.externalMessageId));
      await f.restart();
      await assert.rejects(f.handlers.get("prepare-owner-pilot-successor")(selection));
      const reopenedInspection = await f.handlers.get("inspect-owner-pilot")(selection);
      assert.deepEqual(reopenedInspection.ledger,inspection.ledger);
      assert.deepEqual(reopenedInspection.successor,inspection.successor);
      assert.equal(dispatch().length,3);
    } else if (renewal) {
      const prepare = () => f.handlers.get("prepare-owner-pilot-successor")(selection);
      const ingress = (id, text) => f.ingress(id,text,{chatId:privateChatId,chatType:"p2p"});
      const initial = await prepare();
      const r7Text = initial.command + "\nR7 input";
      await ingress("r7-first",r7Text);
      await eventually(() => f.sql.prepare("SELECT count(*) n FROM managed_launches WHERE state='stopped'").get().n,
        n=>n===2,"R7 lost login reply and stopped");
      assert.equal(counts().managed_restricted_logins,1);
      assert.equal(counts().managed_turns,0);
      const site = {stateDir:dirname(path),projectId:project.id,atomicPredecessor:{release:"r7"}};
      assert.throws(()=>assertAtomicPilotStopped(site,successor.store.snapshot()));
      await assert.rejects(prepare());
      await f.handlers.get("end-owner-pilot-input")(selection);
      await f.closeCurrent();
      // R7 persisted the coarse open failure. Preserve this historical fixture
      // even when the current worker reports a more specific login diagnosis.
      const r7 = dispatch().find(row => row.source_key === "r7-first");
      if (r7.code !== "store_unavailable") {
        const fixture = new DatabaseSync(path);
        try {
          fixture.prepare("UPDATE managed_dispatches SET code='store_unavailable' WHERE id=?").run(r7.id);
        } finally { fixture.close(); }
      }
      const previous = dispatch();
      const beforeRenewal = await f.restart({successor:true,dropLogin:loseRenewedLogin,dropOpen:afterOpen});
      const oldRoutes = beforeRenewal.store.snapshot().managedRuntimeRoutes.activations;
      const oldLink = beforeRenewal.store.snapshot().ownerPilotSuccessor;
      assertAtomicPilotStopped(site,beforeRenewal.store.snapshot());
      const renewed = await prepare();
      assert.match(renewed.command,/授权再登录一次/);
      assert.equal(renewed.predecessorDispatchId,previous[1].id);
      const text = renewed.command+"\nnew first";
      await ingress("r7-first",text);
      assert.deepEqual(dispatch(),previous);
      await ingress("renew-1",text);
      if (loseRenewedLogin) {
        await eventually(() => f.sql.prepare("SELECT count(*) n FROM managed_launches WHERE state='stopped'").get().n,
          n=>n===3,"renewed login reply lost and launch stopped");
        await f.handlers.get("end-owner-pilot-input")(selection);
        await f.closeCurrent();
        await f.restart({successor:true});
        await ingress("renew-1",text);
        await assert.rejects(prepare());
        const inspection = await f.handlers.get("inspect-owner-pilot")(selection);
        assert.deepEqual(inspection.ledger,{status:"observed",loginIntents:2,submissions:0,
          acceptedReceipts:0,terminalReceipts:0,inputs:[]});
        assert.equal(dispatch().length,3);
        assert.equal((await trace()).filter(m=>m==="account/login/start").length,2);
        assert.equal(f.sdkCalls.length,priorSends);
        return;
      }
      await eventually(status,v=>v.state==="login","renewed login");
      writeFileSync(f.restrictedTrace+".verified","synthetic");
      if (afterOpen) {
        await eventually(() => f.sql.prepare("SELECT count(*) n FROM managed_launches WHERE state='stopped'").get().n,
          n=>n===3,"verified account and failed thread open");
        const failure = dispatch()[2];
        assert.ok(["auth_postverification_open_failed","auth_thread_start_rpc"].includes(failure.code));
        await assert.rejects(prepare());
        await f.handlers.get("end-owner-pilot-input")(selection);
        await f.closeCurrent();
        // R8 persisted this less specific diagnosis. Only normalize this local closed fixture
        // when the newer native-open diagnostics are present.
        if (failure.code !== "auth_postverification_open_failed") {
          const db = new DatabaseSync(path);
          try { db.prepare("UPDATE managed_dispatches SET code=? WHERE id=?").run("auth_postverification_open_failed",failure.id); }
          finally { db.close(); }
        }
        const history = dispatch();
        await fsPromises.unlink(f.restrictedTrace+".verified");
        const staleCore = JSON.parse(await readFile(beforeRenewal.store.file,"utf8"));
        const staleRoute = staleCore.managedRuntimeRoutes.activations.at(-1);
        Object.assign(staleRoute,{state:"enabled",code:"enabled"});
        await writeFile(beforeRenewal.store.file,JSON.stringify(staleCore));
        const recoveredOperation = staleCore.ownerPilotRenewal.operationId;
        const restart = await f.restart({successor:true,recoveredOperation,dropOpen:repeatOpen,acceptedExit:independent});
        const r8site = {...site,atomicPredecessor:undefined,recoveredR8:{operationId:recoveredOperation}};
        assert.throws(()=>assertAtomicPilotStopped({...site,atomicPredecessor:{release:"r8"}},restart.store.snapshot()));
        assertAtomicPilotStopped(r8site,restart.store.snapshot());
        const copy = path + ".r8-refusals";
        await fsPromises.copyFile(path,copy);
        const check = new DatabaseSync(copy);
        try {
          for (const sql of [
            "UPDATE managed_dispatches SET code='submission_unknown' WHERE id=?",
            "UPDATE managed_processes SET exit_receipt=NULL WHERE launch IN (SELECT l.id FROM managed_launches l JOIN managed_dispatches d ON d.enrollment=l.enrollment WHERE d.id=?)",
            "DELETE FROM managed_restricted_logins WHERE enrollment=(SELECT enrollment FROM managed_dispatches WHERE id=?)",
          ]) {
            check.exec("BEGIN");
            check.prepare(sql).run(history[2].id);
            assert.throws(()=>inspectPredecessor(check,project.id,ownerApprovals[3]),{code:"activation_unconfirmed"});
            check.exec("ROLLBACK");
          }
        } finally { check.close(); await fsPromises.unlink(copy); }
        assert.equal((await f.handlers.get("snapshot")()).ownerPilotSuccessorProjectId,project.id);
        const another = await prepare();
        assert.equal(another.predecessorDispatchId,history[2].id);
        const closedCore = restart.store.snapshot();
        assert.deepEqual(closedCore.managedRuntimeRoutes.activations[2],{...staleRoute,state:"blocked",code:"closed"});
        assert.deepEqual(closedCore.ownerPilotRenewal,staleCore.ownerPilotRenewal);
        await ingress("renew-1",another.command+"\nstale");
        assert.deepEqual(dispatch(),history);
        await ingress("after-open-1",another.command+"\nnew first");
        await eventually(status,v=>v.state==="login","new grant");
        writeFileSync(f.restrictedTrace+".verified","synthetic");
        if (independent) {
          await eventually(()=>f.sql.prepare("SELECT accept_receipt FROM managed_turns").get()?.accept_receipt,Boolean,"R9 accepted");
          writeFileSync(f.restrictedTrace+".accepted","exit fixture");
          await eventually(()=>f.sql.prepare("SELECT status FROM managed_turns").get()?.status,v=>v==="uncertain","R9 unknown");
          await f.handlers.get("end-owner-pilot-input")(selection);
          await f.closeCurrent();
          await fsPromises.unlink(f.restrictedTrace+".verified");
          // The original R9 binary predates accepted_transport_lost. Reproduce
          // its persisted diagnostic only in the stopped temporary fixture.
          const fixtureDb = new DatabaseSync(path);
          try {
            const r9Dispatch=dispatch()[3];
            assert.ok(["provider_unavailable","accepted_transport_lost"].includes(r9Dispatch.code));
            fixtureDb.prepare("UPDATE managed_dispatches SET code='provider_unavailable' WHERE id=?").run(r9Dispatch.id);
          } finally { fixtureDb.close(); }
          const stale=JSON.parse(await readFile(beforeRenewal.store.file,"utf8"));
          const r9=stale.managedRuntimeRoutes.activations.at(-1);
          Object.assign(r9,{state:"enabled",code:"enabled"});
          await writeFile(beforeRenewal.store.file,JSON.stringify(stale));
          const verificationCopy=path+".r9-settlement";
          await fsPromises.copyFile(path,verificationCopy);
          const reader=new DatabaseSync(verificationCopy);
          try {
            assert.equal(inspectPredecessor(reader,project.id,independentApproval).history.length,4);
            for (const sql of [
              "INSERT INTO managed_workspace_reservations SELECT workspace,id FROM managed_launches WHERE enrollment=(SELECT enrollment FROM managed_dispatches WHERE session IS NOT NULL)",
              "UPDATE managed_turns SET writer_held=1",
              "UPDATE managed_turns SET submission_id='changed'",
              "UPDATE managed_receipts SET payload_hash='changed' WHERE kind='accepted'",
              "UPDATE managed_turns SET terminal_receipt='late'",
            ]) {
              reader.exec("BEGIN");
              reader.exec(sql);
              assert.throws(()=>inspectPredecessor(reader,project.id,independentApproval),{code:"activation_unconfirmed"},sql);
              reader.exec("ROLLBACK");
            }
          } finally { reader.close(); await fsPromises.unlink(verificationCopy); }
          const candidate=await f.restart({
            successor:true, recoveredOperation:r9.activationId, holdLogin: startupFailure,
          });
          const fresh=()=>f.handlers.get("prepare-independent-owner-pilot")(selection);
          await assert.rejects(prepare());
          const card=decisions.independent;
          const setCard=patch=>candidate.store.transact(s=>Object.assign(s.decisions.find(d=>d.id===card.id),patch));
          const original=candidate.store.snapshot().decisions.find(d=>d.id===card.id);
          for (const patch of [{status:"pending"},{choice:"offline_only"},{resolvedBy:"foreign"},{expiresAt:original.createdAt}]) {
            await setCard(patch); await assert.rejects(fresh()); await setCard(original);
          }
          const expired=await fresh();
          const now=performance.now.bind(performance);
          const advance=t.mock.method(performance,"now",()=>now()+130000);
          let plan;
          try {
            await ingress("expired-new",expired.command+"\nexpired");
            plan=await fresh();
            assert.notEqual(plan.command,expired.command);
          } finally { advance.mock.restore(); }
          await f.ingress("wrong-chat",plan.command+"\nwrong",{chatId:"wrong",chatType:"p2p"});
          await f.ingress("wrong-actor",plan.command+"\nwrong",{chatId:privateChatId,chatType:"p2p"},{actorId:"foreign"});
          assert.equal(plan.remainingModelSubmissions,2);
          await ingress("after-open-1",plan.command+"\nold");
          const oldTurn=f.sql.prepare("SELECT * FROM managed_turns").get();
          assert.equal(dispatch().length,4);
          heldSendIndex=f.sdkCalls.length;
          if (renewIndependent) onObserve = async () => ({...witness,workspaceId:"historical-workspace",
            userIdSha256:createHash("sha256").update("historical-user").digest("hex")});
          await ingress("independent-one",plan.command+"\nfirst");
          if (loginDeadline) {
            const login = await eventually(status, (v) => v.state === "login", "issued original device code");
            assert.ok(login.userCode);
            await eventually(() => f.pilotNotices.find((p) => p.data.receive_id === privateChatId), Boolean, "admission notice");
            writeFileSync(f.restrictedTrace + ".fire-timers", "");
            const stopped = await eventually(status, (v) => v.state === "login_expired_stopped", "settled local grant deadline");
            assert.equal(Object.hasOwn(stopped, "userCode"), false);
            assert.equal(Object.hasOwn(stopped, "prefix"), false);
            const d = dispatch().find((d) => d.source_key === "independent-one");
            assert.equal(d.code, "auth_grant_deadline");
            assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE task=?").get(d.task).n, 0);
            const check = () => f.handlers.get("check")();
            await Promise.all([check(), check()]);
            const notices = f.sdkCalls.slice(heldSendIndex);
            assert.equal(notices.length, 1);
            assert.equal(notices[0].input.data.receive_id, privateChatId);
            assert.match(notices[0].input.data.content, /本地授权期限已到.*登录已结束.*无需重发/u);
            assert.doesNotMatch(notices[0].input.data.content, /SYNTHETIC-ONLY|服务端|远端/u);
            await f.closeCurrent();
            await f.restart({successor:true});
            assert.equal((await status()).state, "login_expired_stopped");
            await check();
            assert.equal(f.sdkCalls.length, heldSendIndex+1);
            return;
          }
          if (startupFailure) {
            const check = () => f.handlers.get("check")();
            const currentDispatch = () => dispatch().find(d=>d.source_key==="independent-one");
            const launch = () => f.sql.prepare("SELECT * FROM managed_launches WHERE enrollment=?").get(currentDispatch().enrollment);
            await eventually(() => existsSync(f.restrictedTrace + ".login-started"), Boolean, "login RPC entered");
            assert.equal(launch().state,"active");
            assert.equal((await status()).state,"login_starting");
            await check();
            assert.equal(f.sdkCalls.length,heldSendIndex);

            writeFileSync(f.restrictedTrace+".login-outcome",startupFailure === "foreign-binding" ? "403" : startupFailure);
            if (startupFailure === "account-read") {
              const device = await eventually(status, (v) => v.state === "login", "real challenge before account read");
              assert.equal(device.userCode, "SYNTHETIC-ONLY");
              writeFileSync(f.restrictedTrace + ".verified", "synthetic");
            }
            await eventually(()=>launch().state,v=>v==="stopped","R10 processes stopped",15000);
            const d=currentDispatch();
            assert.equal(d.code,loginStartupOutcomes[startupFailure]);
            assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_processes WHERE launch=? AND exit_receipt IS NOT NULL").get(launch().id).n,2);
            if (startupFailure === "foreign-binding") {
              await candidate.store.transact((s) => {
                s.projects.find((p) => p.id === project.id).ownerChatId = "foreign-dm";
              });
            }
            if (startupFailure === "account-read" || startupFailure === "foreign-binding") {
              assert.equal((await status()).state, startupFailure === "foreign-binding" ? "authorization_ended" : "trial_stopped");
              await check();
              assert.equal(f.sdkCalls.length, heldSendIndex);
              assert.ok(!candidate.store.snapshot().messages.some(m=>m.kind==="owner-pilot-startup-notice"));
              return;
            }
            if (renewIndependent) {
              await check();
              const previousNotice = candidate.store.snapshot().messages.find(
                (m) => m.kind === "owner-pilot-startup-notice" && m.ownerPilotDispatchId === d.id,
              );
              assert.equal(previousNotice.status,"sent");
              await f.handlers.get("end-owner-pilot-input")(selection);
              const originalOperation=candidate.store.snapshot().ownerIndependentTrial;
              const r10Core = candidate.store.snapshot();
              await f.closeCurrent();
              // Optional input for the private paired publisher rehearsal.
              const exportDir = process.env.CINGCING_TEST_R10_HANDOFF_DIR;
              if (exportDir) {
                if ((await fsPromises.readdir(exportDir)).length) throw Error("Expected empty test export");
                await fsPromises.copyFile(path,join(exportDir,"conversations.sqlite"));
                await fsPromises.copyFile(candidate.store.file,join(exportDir,"state.json"));
                await writeFile(join(exportDir,"credential-intents.json"),JSON.stringify({version:1,keys:{}}),{flag:"wx"});
              }
              // All tampering happens on a detached copy of the synthetic predecessor.
              const copied = await fsPromises.mkdtemp(join(f.base, "r10-handoff-"));
              const copyPath = join(copied, "conversations.sqlite");
              await fsPromises.copyFile(path, copyPath);
              const controlDb = new DatabaseSync(copyPath);
              const site = {stateDir:copied,projectId:project.id,atomicPredecessor:{release:"r10"},
                independentR10Operation:originalOperation.operationId};
              try {
                assertAtomicPilotStopped(site,r10Core);
                assert.throws(()=>assertAtomicPilotStopped(site,{...r10Core,ownerIndependentReplyClaims:[
                  {outboxId:"unjoined",externalId:"unjoined"}]}));
                assert.throws(()=>assertAtomicPilotStopped({...site,independentR10Operation:"wrong"},r10Core));
                assert.equal(inspectPredecessor(controlDb,project.id,independentLoginRenewal).history.length,5);
                const originalLaunch=launch().id;
                const enrollment=d.enrollment;
                for (const [sql,args] of [
                  ["UPDATE managed_processes SET exit_receipt=NULL WHERE launch=? AND role='app-server'",[originalLaunch]],
                  ["UPDATE managed_launches SET stop_receipt=NULL WHERE id=?",[originalLaunch]],
                  ["UPDATE managed_dispatches SET code='auth_account_read_rpc_failed' WHERE id=?",[d.id]],
                  ["DELETE FROM managed_restricted_logins WHERE enrollment=?",[enrollment]],
                  ["INSERT INTO managed_workspace_reservations SELECT workspace,id FROM managed_launches WHERE id=?",[originalLaunch]],
                ]) {
                  controlDb.exec("BEGIN");
                  try {
                    controlDb.prepare(sql).run(...args);
                    assert.throws(()=>inspectPredecessor(controlDb,project.id,independentLoginRenewal),{code:"activation_unconfirmed"});
                  } finally {controlDb.exec("ROLLBACK");}
                }
                controlDb.exec("BEGIN");
                try {
                  const priorSession={...controlDb.prepare("SELECT * FROM owned_sessions").get(),
                    id:randomUUID(),provider_session:randomUUID(),creation_receipt:randomUUID(),
                    conversation:controlDb.prepare("SELECT conversation FROM managed_enrollments WHERE id=?").get(enrollment).conversation};
                  controlDb.prepare("INSERT INTO owned_sessions VALUES ("+Object.keys(priorSession).map(()=>"?")+")").run(...Object.values(priorSession));
                  assert.throws(()=>inspectPredecessor(controlDb,project.id,independentLoginRenewal),{code:"activation_unconfirmed"});
                } finally {controlDb.exec("ROLLBACK");}
              } finally {controlDb.close();await fsPromises.rm(copied,{recursive:true,force:true});}
              let issuerPort, requests=0;
              if (issuerFailure) {
                const issuer=createServer((req,res)=>{
                  req.resume();
                  assert.equal(req.url,"/api/accounts/deviceauth/usercode");
                  assert.equal(req.method,"POST");
                  requests++;
                  if (withheldRenewal) return;
                  setTimeout(()=>{res.writeHead(403);res.end("synthetic issuer denial");},11000).unref();
                });
                await new Promise((resolve,reject)=>issuer.once("error",reject).listen(0,"127.0.0.1",resolve));
                t.after(()=>new Promise(resolve=>{issuer.close(resolve);issuer.closeAllConnections();}));
                issuerPort=issuer.address().port;
              }
              let successor;
              const operationSite = {projectId:project.id,activeProjects:[project.id,...Array.from({length:8},(_,i)=>`peer-${i}`)]};
              const siteCheck = partialRecovery ? () => assertTargetConnections(successor.store.snapshot(),operationSite) : undefined;
              successor = await f.restart({successor:true,native:true,issuerPort,siteCheck,recoveredOperation:originalOperation.operationId});
              if (partialRecovery) {
                await successor.store.transact(s=>{
                  const [p]=s.projects;
                  for (const [index,id] of operationSite.activeProjects.slice(1).entries()) s.projects.push({
                    ...p,id,appId:id,terminalHandle:id,worktreeId:id,connectionStatus:index<3?"connected":"reconnecting",
                  });
                });
                const counts=()=>f.sql.prepare("SELECT (SELECT count(*) FROM managed_restricted_logins) logins,(SELECT count(*) FROM managed_turns WHERE submission_id IS NOT NULL) submissions").get();
                const priorCounts=counts();
                const beforeReads=calls.filter(x=>x==="select").length;
                const actual=successor.runtime.connections.get(project.id);
                successor.runtime.connections.set(project.id,{...actual});
                try { await assert.rejects(fresh(),{code:"pilot_feishu_unavailable"}); }
                finally {successor.runtime.connections.set(project.id,actual);}
                await successor.store.transact(s=>s.projects.at(-1).status="paused");
                await assert.rejects(fresh(),{code:"pilot_site_roster_changed"});
                await successor.store.transact(s=>s.projects.at(-1).status="active");
                const tmp = new DatabaseSync(path);
                const stopped=launch();
                try {
                  tmp.prepare("UPDATE managed_launches SET stop_receipt=NULL WHERE id=?").run(stopped.id);
                  await assert.rejects(fresh(),{code:"pilot_predecessor_unconfirmed"});
                } finally {
                  tmp.prepare("UPDATE managed_launches SET stop_receipt=? WHERE id=?").run(stopped.stop_receipt,stopped.id);
                  tmp.close();
                }
                assert.equal(calls.filter(x=>x==="select").length,beforeReads);
                onObserve=async()=>({error:"synthetic-invalid",email:"private-test@example.invalid"});
                await assert.rejects(fresh(),{code:"OWNER_ACCOUNT_OBSERVATION_INVALID"});
                assert.deepEqual(counts(),priorCounts);
              }
              const selected = wrongIsolatedAccount ? {...witness,workspaceId:"newly-selected-workspace"} : witness;
              onObserve = async () => selected;
              if (scenario.endsWith("independent-recover")) {
                for (const change of [{workspaceId:"replaced-workspace"},{userIdSha256:"6".repeat(64)},
                    {planType:"plus"},{backendOrigin:"https://other.invalid"}]) {
                  const old = await fresh();
                  const count = f.sql.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n;
                  onObserve = async () => ({...selected,...change});
                  await ingress("mismatch-"+Object.keys(change)[0],old.command+"\nnew input");
                  assert.equal((await status()).state,"selection_changed");
                  assert.equal(dispatch().length,5);
                  assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n,count);
                  assert.equal(successor.store.snapshot().ownerIndependentLoginRenewal,undefined);
                  onObserve = async () => selected;
                  assert.notEqual((await fresh()).command,old.command);
                  await ingress("stale-"+Object.keys(change)[0],old.command+"\nstale");
                  assert.equal(dispatch().length,5);
                }
              }
              const preselectCounts = () => f.sql.prepare("SELECT (SELECT count(*) FROM managed_restricted_logins) logins,(SELECT count(*) FROM managed_turns WHERE submission_id IS NOT NULL) submits").get();
              const snapshotBeforePrepare = preselectCounts();
              const offer=await fresh();
              assert.match(offer.command,/授权额外登录一次/);
              assert.equal(offer.selection.email,"owner@fixture.invalid");
              assert.equal(offer.selection.workspaceId,selected.workspaceId);
              assert.equal(offer.selection.workspaceName,"Synthetic selected workspace");
              assert.ok(offer.command.includes(offer.selection.reference));
              for (const privateLabel of [offer.selection.email, selected.workspaceId, selected.userIdSha256,offer.selection.workspaceName])
                assert.ok(!offer.command.includes(privateLabel));
              if (partialRecovery) {
                await successor.store.transact(s=>{s.projects[1].connectionStatus="reconnecting";s.projects[5].connectionStatus="connected";});
              }
              assert.equal(offer.command,(await fresh()).command);
              assert.deepEqual(preselectCounts(),snapshotBeforePrepare);
              await f.ingress("wrong-new-actor",offer.command+"\nnew first",{chatId:privateChatId,chatType:"p2p"},{actorId:"foreign"});
              await f.ingress("wrong-new-chat",offer.command+"\nnew first",{chatId:"foreign",chatType:"p2p"});
              await ingress("independent-one",offer.command+"\nreplay");
              assert.equal(dispatch().length,5);
              const loginCount = () => f.sql.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n;
              const originalLogins = loginCount();
              const callsTo = method => readFileSync(f.restrictedTrace,"utf8").trim().split("\n").map(JSON.parse)
                .filter(f=>f.method===method && f.port!=="native-read").length;
              const beforeWire = ["account/login/start","thread/start","turn/start"].map(callsTo);
              if (ownerChangedBeforeLogin || ownerChangedBeforeThread)
                onObserve = async () => successor.store.snapshot().ownerIndependentLoginRenewal &&
                  (ownerChangedBeforeLogin || loginCount() > originalLogins)
                  ? {...selected, workspaceId:"changed-after-confirmation"} : selected;
              await ingress("r11-one",offer.command+"\nnew first");
              if (ownerChangedBeforeLogin) {
                await eventually(status,v=>v.state==="selection_stopped","precharge account changed");
                await eventually(()=>f.sql.prepare("SELECT count(*) n FROM managed_launches WHERE state!='stopped'").get().n,n=>n===0,"uncharged stop");
                assert.equal(loginCount(),originalLogins);
                assert.deepEqual(["account/login/start","thread/start","turn/start"].map(callsTo),beforeWire);
                assert.equal(dispatch().length,6);
                assert.equal((await f.handlers.get("inspect-owner-pilot")(selection)).ledger.submissions,0);
                await f.handlers.get("end-owner-pilot-input")(selection);
                return;
              }
              if (issuerFailure) {
                const failure=await eventually(status,v=>v.state==="startup_failed" && v.additionalLoginSpent,
                  "bounded renewed native issuer outcome",withheldRenewal ? 36000 : 24000);
                assert.equal(failure.code,withheldRenewal ? "auth_login_start_rpc_timeout" : "auth_login_start_http_403");
                assert.equal(requests,1);
                const view=await f.handlers.get("inspect-owner-pilot")(selection);
                assert.deepEqual([view.ledger.loginIntents,view.ledger.submissions,view.ledger.terminalReceipts],[2,0,0]);
                await Promise.all([check(),check()]);
                const notices=successor.store.snapshot().messages.filter(m=>m.kind==="owner-pilot-startup-notice");
                assert.equal(notices.length,2);
                assert.deepEqual(notices.find(m=>m.id===previousNotice.id),previousNotice);
                assert.notEqual(notices[0].ownerPilotDispatchId,notices[1].ownerPilotDispatchId);
                const newOperation=successor.store.snapshot().ownerIndependentLoginRenewal;
                await f.handlers.get("end-owner-pilot-input")(selection);
                await f.closeCurrent();
                await f.restart({successor:true,recoveredOperation:newOperation.operationId});
                await assert.rejects(fresh());
                await ingress("r11-one",offer.command+"\nold");
                assert.equal(requests,1);
                assert.equal(dispatch().length,6);
                return;
              }
              await eventually(status,v=>v.state==="login","new isolated login after explicit DM");
              if (partialRecovery) await successor.store.transact(s=>s.projects[2].connectionStatus="reconnecting");
              writeFileSync(f.restrictedTrace+".verified","synthetic");
              if (wrongIsolatedAccount || ownerChangedBeforeThread) {
                assert.equal(callsTo("thread/start"),beforeWire[1]);
                assert.equal(callsTo("turn/start"),beforeWire[2]);
              }
              if (ownerChangedBeforeThread) {
                await eventually(status,v=>v.state==="selection_stopped","verified child but parent selection changed");
                assert.equal(loginCount(),originalLogins+1);
                assert.equal((await f.handlers.get("inspect-owner-pilot")(selection)).ledger.submissions,0);
                assert.equal(f.sql.prepare("SELECT count(*) n FROM owned_sessions WHERE conversation=(SELECT conversation FROM managed_enrollments WHERE approval=?)").get(independentLoginRenewal).n,0);
                await f.handlers.get("end-owner-pilot-input")(selection);
                return;
              }
              if (wrongIsolatedAccount) {
                const result=await eventually(()=>dispatch().find(r=>r.source_key==="r11-one"),r=>!!r?.code,"isolated account rejected");
                assert.equal(result.code,"auth_workspace_witness_mismatch");
                assert.equal((await eventually(status,v=>v.state==="selection_stopped","binding mismatch feedback")).canEnd,true);
                const view=await f.handlers.get("inspect-owner-pilot")(selection);
                assert.equal(view.ledger.loginIntents,2);
                assert.equal(view.ledger.submissions,0);
                assert.equal(f.sql.prepare("SELECT count(*) n FROM owned_sessions WHERE conversation=(SELECT conversation FROM managed_enrollments WHERE approval=?)").get(independentLoginRenewal).n,0);
                await f.handlers.get("end-owner-pilot-input")(selection);
                return;
              }
              await eventually(status,v=>v.state==="ready" && v.round===2,"first renewed receipt");
              const second=await status();
              await ingress("independent-one",second.prefix+"\nold source");
              assert.equal(dispatch().length,6);
              if (ownerChangedBeforeSecond) onObserve = async () => ({...selected, userIdSha256:"9".repeat(64)});
              await ingress("r11-two",second.prefix+"\nnew second");
              if (ownerChangedBeforeSecond) {
                await eventually(status,v=>v.state==="selection_stopped","owner switched before second submission");
                const view=await f.handlers.get("inspect-owner-pilot")(selection);
                assert.equal(view.ledger.submissions,1);
                assert.equal(view.ledger.terminalReceipts,1);
                assert.equal(callsTo("turn/start"),beforeWire[2]+1);
                assert.deepEqual(view.ledger.inputs.map(i=>i.sourceKey),["r11-one"]);
                await f.handlers.get("end-owner-pilot-input")(selection);
                return;
              }
              await eventually(status,v=>v.state==="delivered","second renewed receipt");
              const observation=await f.handlers.get("inspect-owner-pilot")(selection);
              assert.deepEqual([observation.ledger.loginIntents,observation.ledger.submissions,
                observation.ledger.acceptedReceipts,observation.ledger.terminalReceipts],[2,2,2,2]);
              assert.deepEqual(observation.ledger.inputs.map(i=>i.sourceKey),["r11-one","r11-two"]);
              const updated=successor.store.snapshot();
              assert.deepEqual(updated.ownerIndependentTrial,originalOperation);
              assert.equal(updated.ownerIndependentLoginRenewal.predecessorDispatchId,d.id);
              assert.equal(updated.ownerIndependentLoginRenewal.sourceKey,"r11-one");
              const approvedScope = updated.ownerIndependentLoginRenewal.confirmedAccountScope;
              assert.equal(approvedScope.slice(0,12),offer.selection.reference);
              assert.ok(updated.ownerIndependentLoginRenewal.operationId.endsWith("."+approvedScope));
              const durable = JSON.stringify(updated.ownerIndependentLoginRenewal);
              for (const val of [offer.selection.email,selected.userIdSha256,selected.workspaceId,offer.selection.workspaceName])
                assert.ok(!durable.includes(val));
              assert.equal(updated.managedRuntimeRoutes.activations.at(-1).costApprovalId,independentApproval);
              assert.deepEqual(f.sql.prepare("SELECT * FROM managed_turns WHERE id=?").get(oldTurn.id),oldTurn);
              assert.deepEqual(currentDispatch(),d);
              await assertSharedSuccessorBudget(f.sql,join(f.base,"independent-budget-copy.sqlite"),
                {currentApproval:independentLoginRenewal,previousApproval:independentApproval,accountWitness:selected});
              assert.deepEqual(updated.messages.filter(m=>m.kind==="owner-pilot-startup-notice"),[previousNotice]);
              await f.handlers.get("end-owner-pilot-input")(selection);
              await f.closeCurrent();
              await f.restart({successor:true,recoveredOperation:originalOperation.operationId});
              await assert.rejects(fresh());
              await ingress("r11-one",offer.command+"\nagain");
              assert.equal(dispatch().length,7);
              return;
            }
            const failed = {state:"startup_failed",round:1,phase:"login_start",code:d.code,ordinaryReplyTarget:"original-owner"};
            if (startupFailure === "fail") {
              // Older receipts still describe the same stopped dispatch.
              const db = new DatabaseSync(path);
              try {
                const setCode = db.prepare("UPDATE managed_dispatches SET code=? WHERE id=?");
                try {
                  setCode.run("auth_login_start_unrecognized", d.id);
                  assert.equal((await status()).state, "trial_stopped");
                  await check();
                  assert.equal(f.sdkCalls.length, heldSendIndex);
                  setCode.run("auth_login_start_rpc_failed", d.id);
                  assert.deepEqual(await status(), {...failed,code:"auth_login_start_rpc_failed",canEnd:true});
                } finally { setCode.run(d.code, d.id); }
              } finally { db.close(); }
            }
            assert.deepEqual(await status(),{...failed,canEnd:true});
            let currentPlugin = candidate;
            const notice = () => currentPlugin.store.snapshot().messages.filter(m=>m.kind==="owner-pilot-startup-notice");
            assert.deepEqual(notice(),[]);
            if (startupFailure === "fail") {
              await f.closeCurrent();
              currentPlugin = await f.restart({successor:true});
              assert.deepEqual(await status(),failed);
            }
            const sent = f.sdkCalls.length;
            const prior = dispatch().slice(0,4);
            const ordinaryBefore = f.counts.models;
            ownerTerminalState.connected = true;
            await Promise.all([check(),check()]);
            assert.equal(f.sdkCalls.length,sent+1);
            assert.equal(notice().length,1);
            assert.equal(notice()[0].ownerPilotDispatchId,d.id);
            assert.equal(notice()[0].status,startupFailure==="reject-late" ? "uncertain" : "sent");
            const {input}=f.sdkCalls[sent];
            assert.equal(input.params.receive_id_type,"chat_id");
            assert.equal(input.data.receive_id,privateChatId);
            assert.equal(input.data.uuid,notice()[0].id);
            assert.match(input.data.content,/登录启动请求失败.*无需重发/u);
            assert.doesNotMatch(input.data.content,/SYNTHETIC-ONLY|synthetic RPC refusal/u);
            await ingress("ordinary-after-r10","普通输入仍给负责人");
            assert.equal(f.counts.models,ordinaryBefore+1);
            await ingress("independent-one",plan.command+"\nsame attempt");
            assert.deepEqual(await status(),startupFailure==="fail" ? failed : {...failed,canEnd:true});
            await check();
            assert.equal(f.sdkCalls.length,sent+1);
            assert.deepEqual(dispatch(),[...prior,d]);
            assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_deliveries WHERE dispatch=?").get(d.id).n,0);
            assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE task=?").get(d.task).n,0);
            assert.deepEqual((await f.handlers.get("inspect-owner-pilot")(selection)).ledger.inputs,[]);
            await f.closeCurrent();
            const restarted=await f.restart({successor:true});
            assert.deepEqual(await status(),failed);
            await check();
            assert.equal(f.sdkCalls.length,sent+1);
            assert.deepEqual(restarted.store.snapshot().messages.filter(m=>m.kind==="owner-pilot-startup-notice"),notice());
            assert.deepEqual(dispatch(),[...prior,d]);
            return;
          }
          const device = await eventually(status,v=>v.state==="login","independent login");
          assert.equal(device.userCode,"SYNTHETIC-ONLY");
          assert.equal(device.verificationUrl,"https://auth.openai.com/codex/device");
          writeFileSync(f.restrictedTrace+".verified","synthetic");
          await eventually(()=>f.sdkCalls.length,n=>n===heldSendIndex+1,"first sender awaits external receipt");
          assert.equal((await status()).prefix,undefined);
          await ingress("early-second",plan.command+"\nearly");
          assert.equal(dispatch().length,5);
          if (cardCollision || dbCollision) {
            // This copy exercises Context's final transaction even when a
            // conflicting prior source has no corresponding receipt in Main.
            const copy=path+".receipt-collision";
            await fsPromises.copyFile(path,copy);
            const db=new DatabaseSync(copy);
            const attempt=db.prepare("SELECT outbox_id,attempt_id,target_digest,runtime_owner FROM managed_deliveries").get();
            db.close();
            const copiedStore=new ConversationStore(copy);
            try {
              const out=copiedStore.managedOutboundState({runtimeOwner:attempt.runtime_owner});
              const receipt={attemptId:attempt.attempt_id,targetDigest:attempt.target_digest,receiptId:randomUUID(),externalMessageId:"after-open-1"};
              assert.deepEqual(out.settleForkReceipt(receipt),{receiptConflict:true});
              assert.equal(out.readStatus({outboxId:attempt.outbox_id}).state,"uncertain");
            } finally { copiedStore.close(); await fsPromises.unlink(copy); }

            let externalId=original.messageId;
            if (dbCollision) {
              // A different local project with the same app received this ID.
              // Seed only Context so Main must rely on its original fork's CAS.
              const db=new ConversationStore(path);
              try {
                const scope={projectId:"peer-project",channelId:"other-chat",agentId:"owner"};
                db.registerAgent({projectId:scope.projectId,agentId:"owner"});
                db.registerChannel({...scope,mainAgentId:"owner",kind:"private"});
                const ctl=db.managedExecutorState({runtimeOwner:"peer-fixture"});
                const approvalId="peer-approval";
                const peer=ctl.enroll({scope,approvalId,authorizationVersion:1,
                  providerProfileId:"peer",workspacePath:f.workspace});
                externalId="peer-already-received";
                ctl.admit({enrollmentId:peer.enrollmentId,authorizationVersion:1,sourceKey:externalId,actorId:"peer-owner",
                  body:"unrelated",references:[],target:{ownerId:"peer-owner",endpointId:"peer-endpoint"},
                  sendTarget:{approvalId,approvalRevision:1,appId:project.appId,brand:"feishu",externalChatId:scope.channelId,
                    chatType:"p2p",targetId:"owner",bindingRevision:0}});
              } finally { db.close(); }
            }
            firstSend.resolve({code:0,data:{message_id:externalId}});
            await eventually(()=>f.sql.prepare("SELECT state FROM managed_deliveries ORDER BY rowid DESC LIMIT 1").get()?.state,v=>v==="uncertain","card cannot become a reply receipt");
            const disposition=f.sql.prepare("SELECT attempt_id,blocked_code,receipt_id,external_message_id FROM managed_deliveries").get();
            assert.ok(disposition.attempt_id);
            assert.equal(disposition.blocked_code,"INVALID_RESPONSE");
            assert.equal(disposition.receipt_id,null);
            assert.equal(disposition.external_message_id,null);
            assert.equal((await status()).prefix,undefined);
            await f.handlers.get("end-owner-pilot-input")(selection);
            await f.closeCurrent(); const restarted=await f.restart({successor:true});
            await assert.rejects(fresh());
            await ingress("independent-one",plan.command+"\nsame attempt");
            const core=restarted.store.snapshot();
            assert.deepEqual(core.decisions.find(d=>d.id===card.id),original);
            assert.deepEqual(f.sql.prepare("SELECT * FROM managed_turns WHERE id=?").get(oldTurn.id),oldTurn);
            assert.equal(dispatch().length,dbCollision ? 6 : 5);
            assert.equal((await trace()).filter(m=>m==="turn/start").length,2);
            assert.equal(f.sdkCalls.length,heldSendIndex+1);
            assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_deliveries WHERE state='sent'").get().n,0);
            return;
          }
          if (lateEnd) {
            const ending=f.handlers.get("end-owner-pilot-input")(selection);
            await eventually(()=>candidate.store.snapshot().managedRuntimeRoutes.activations.at(-1).state,v=>v==="blocked","sender fenced");
            firstSend.resolve(fixtureReceipt(heldSendIndex));
            assert.equal((await ending).state,"ended");
            await f.closeCurrent(); await f.restart({successor:true});
            await assert.rejects(fresh());
            assert.deepEqual(await status(),{state:"trial_stopped"});
            assert.equal(dispatch().length,5);
            assert.equal((await trace()).filter(m=>m==="turn/start").length,2);
            return;
          }
          firstSend.resolve(fixtureReceipt(heldSendIndex));
          const second=await eventually(status,v=>v.state==="ready" && v.round===2,"first sent");
          await ingress("renew-1",second.prefix+"\nstale historical source");
          assert.equal((await status()).prefix,second.prefix);
          await ingress("independent-two",second.prefix+"\nsecond");
          await eventually(status,v=>v.state==="delivered" && v.sent===2,"second sent");
          assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n,3);
          assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_deliveries WHERE state='sent' AND external_message_id IS NOT NULL").get().n,2);
          assert.deepEqual(f.sql.prepare("SELECT * FROM managed_turns WHERE id=?").get(oldTurn.id),oldTurn);
          await f.handlers.get("end-owner-pilot-input")(selection);
          await f.closeCurrent(); await f.restart({successor:true});
          await assert.rejects(fresh()); await assert.rejects(prepare());
          await ingress("independent-one",plan.command+"\nfirst");
          assert.equal(dispatch().length,6);
          const ledger=(await f.handlers.get("inspect-owner-pilot")(selection)).ledger;
          assert.equal(ledger.loginIntents,1);
          assert.deepEqual([ledger.submissions,ledger.acceptedReceipts,ledger.terminalReceipts],[2,2,2]);
          assert.equal((await trace()).filter(m=>m==="turn/start").length,3);
          return;
        }
        if (repeatOpen) {
          await eventually(()=>dispatch()[3]?.code,code=>code==="auth_thread_start_rpc","narrow verified-open failure");
          await f.handlers.get("end-owner-pilot-input")(selection);
          await f.closeCurrent();
          await f.restart({successor:true});
          const fresh = await prepare();
          assert.equal(fresh.predecessorDispatchId,dispatch()[3].id);
          assert.equal((await f.handlers.get("inspect-owner-pilot")(selection)).ledger.loginIntents,3);
          assert.equal((await trace()).filter(m=>m==="turn/start").length,0);
          return;
        }
        const next = await eventually(status,v=>v.state==="ready"&&v.round===2,"first confirmation");
        await ingress("after-open-2",next.prefix+"\nnew second");
        await eventually(status,v=>v.state==="delivered"&&v.sent===2,"second confirmation");
        const view = await f.handlers.get("inspect-owner-pilot")(selection);
        await assertSharedSuccessorBudget(f.sql,path+".cross-trial-budget",{currentApproval:ownerApprovals[3],previousApproval:ownerApprovals[2]});
        const audit = view.successor.history;
        assert.deepEqual(audit.map(s=>s.dispatchId),history.map(d=>d.id));
        assert.deepEqual(audit.map(s=>s.loginLaunchId!==null),[false,true,true]);
        for (const item of audit) {
          assert.equal(f.sql.prepare("SELECT stop_receipt FROM managed_launches WHERE id=?").get(item.launchId).stop_receipt,item.stopReceipt);
          assert.deepEqual(f.sql.prepare("SELECT role,exit_receipt AS receipt FROM managed_processes WHERE launch=? ORDER BY role").all(item.launchId)
            .map(r=>({...r})),item.processExits);
        }
        assert.equal(view.ledger.loginIntents,3);
        assert.equal(view.ledger.submissions,2);
        assert.deepEqual(view.ledger.inputs.map(i=>i.externalMessageId),[fixtureReceipt(priorSends).data.message_id,fixtureReceipt(priorSends+1).data.message_id]);
        await f.handlers.get("end-owner-pilot-input")(selection);
        await f.closeCurrent();
        await f.restart({successor:true});
        await assert.rejects(prepare());
        await ingress("after-open-1",another.command+"\nnew first");
        assert.deepEqual((await f.handlers.get("inspect-owner-pilot")(selection)).ledger,view.ledger);
        assert.deepEqual(dispatch().slice(0,3),history);
        assert.equal((await trace()).filter(m=>m==="turn/start").length,2);
        return;
      }
      const next = await eventually(status,v=>v.state==="ready" && v.round===2,"renewed first receipt");
      if (loseReceipt) heldSendIndex = f.sdkCalls.length;
      await ingress("renew-2",next.prefix+"\nnew second");
      if (loseReceipt) {
        await eventually(() => f.sql.prepare("SELECT count(*) n FROM managed_deliveries WHERE state='uncertain'").get().n,
          n=>n===1,"second send receipt missing");
      } else {
        await eventually(status,v=>v.state==="delivered" && v.sent===2,"renewed second receipt");
      }
      const sent = f.sdkCalls.length;
      assert.equal(sent,priorSends+2);
      const state = beforeRenewal.store.snapshot();
      assert.deepEqual(state.ownerPilotSuccessor,oldLink);
      assert.deepEqual(state.managedRuntimeRoutes.activations.slice(0,2),oldRoutes);
      assert.equal(state.ownerPilotRenewal.sourceKey,"renew-1");
      assert.equal(state.ownerPilotRenewal.predecessorDispatchId,r7.id);
      const ledger=(await f.handlers.get("inspect-owner-pilot")(selection)).ledger;
      assert.equal(ledger.loginIntents,2);
      assert.equal(ledger.submissions,2);
      assert.equal(ledger.acceptedReceipts,2);
      assert.equal(ledger.terminalReceipts,2);
      assert.deepEqual(ledger.inputs.map(i=>i.externalMessageId),[
        fixtureReceipt(priorSends).data.message_id,loseReceipt ? null : fixtureReceipt(priorSends+1).data.message_id]);
      assert.deepEqual(dispatch().slice(0,2),previous);
      await f.handlers.get("end-owner-pilot-input")(selection);
      await f.closeCurrent();
      await f.restart({successor:true});
      await assert.rejects(prepare());
      await ingress("renew-1",text);
      assert.deepEqual((await f.handlers.get("inspect-owner-pilot")(selection)).ledger,ledger);
      await ingress("renew-2",next.prefix+"\nnew second");
      assert.equal(f.sdkCalls.length,sent);
      assert.equal(dispatch().length,4);
      assert.equal((await trace()).filter(m=>m==="account/login/start").length,2);
      assert.equal((await trace()).filter(m=>m==="turn/start").length,2);
    } else if (scenario === "prelogin-successor-native") {
      const hold = () => { heldSendIndex = f.sdkCalls.length; };
      const release = () => firstSend.resolve(fixtureReceipt(heldSendIndex));
      await checkNativeSuccessor(t, f, successor, selection, status, privateChatId, d, hold, release);
    }
    return;
  }
  const challenge = await eventually(status, (v) => v.state === "login", "original panel login challenge");
  assert.equal(challenge.verificationUrl, "https://auth.openai.com/codex/device");
  assert.ok(challenge.userCode);
  if (scenario === "native-open") {
    const db = new DatabaseSync(join(f.domain.actualRoot, "conversations.sqlite"));
    try {
      // Stop at the SQLite submission boundary after creation and binding.
      db.exec("CREATE TRIGGER offline_stop_before_turn BEFORE INSERT ON managed_turns BEGIN SELECT RAISE(ABORT,'offline boundary'); END");
      writeFileSync(f.restrictedTrace + ".verified", "synthetic owner completion");
      const { id: dispatchId } = f.sql.prepare("SELECT id FROM managed_dispatches").get();
      const result = await eventually(
        () => f.service.control("managedStatus", { dispatchId }),
        v => ["failed", "blocked", "uncertain"].includes(v.state), "open boundary",
      );
      const trace = (await fsPromises.readFile(f.restrictedTrace, "utf8")).trim().split("\n").map(JSON.parse);
      const native = trace.filter(row => row.port === "native-read");
      const inventory = native.filter(row => row.method === "mcpServerStatus/list")
        .map(row => [row.runtimeStatus, row.toolCount]);
      t.diagnostic(JSON.stringify({ code: result.code, methods: native.map(row => row.method), inventory }));
      assert.deepEqual(inventory, [[null, 2], ["connected", 2]]);
      assert.equal(native.filter(row => row.method === "thread/start").length, 1);
      assert.equal(f.sql.prepare("SELECT count(*) n FROM owned_sessions WHERE creation_receipt IS NOT NULL AND contract_receipt IS NOT NULL").get().n, 1);
      assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_dispatches WHERE session IS NOT NULL AND launch IS NOT NULL").get().n, 1);
      assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns").get().n, 0);
      assert.equal(trace.some(row => row.method === "turn/start"), false);
      assert.equal(f.sdkCalls.length, priorSends);
    } finally {
      db.close();
    }
    await f.handlers.get("end-owner-pilot-input")(selection);
    return;
  }
  if (scenario === "panel-reconnect") {
    const slot = f.live.runtime.connections.get(project.id);
    const service = f.live.runtime.contextJournal.service;
    const processRow = () => f.sql.prepare("SELECT pid,exit_receipt FROM managed_processes WHERE role='app-server'").get();
    const original = processRow();
    const generation = f.live.runtime.project(project.id).componentHealth.transport.generation;
    async function socket(state) {
      f.syntheticSdkState(state);
      await eventually(() => slot.getHealthSnapshot().sdkState, (v) => v === state, "original SDK health");
      assert.equal(f.live.runtime.connections.get(project.id), slot);
      assert.equal(f.live.runtime.project(project.id).componentHealth.transport.generation, generation);
      assert.equal(f.live.runtime.contextJournal.service, service);
      assert.deepEqual(processRow(), original);
    }
    await socket("reconnecting");
    await socket("connected");
    assert.equal((await status()).state, "login");
    await socket("reconnecting");
    const hidden = await status();
    assert.equal(hidden.state, "connection_wait");
    assert.equal(Object.hasOwn(hidden,"userCode"), false);
    await socket("connected");
    const restored = await status();
    assert.equal(restored.state, "login");
    assert.deepEqual([restored.userCode,restored.expiresAt], [challenge.userCode,challenge.expiresAt]);
    await eventually(() => f.pilotNotices.length, (n) => n === 1, "one original admission notice");
    const [notice] = f.pilotNotices;
    assert.equal(notice.params.receive_id_type, "chat_id");
    assert.equal(notice.data.receive_id, privateChatId);
    assert.match(notice.data.content, /已受理.*面板.*无需重发/u);
    assert.doesNotMatch(notice.data.content, /SYNTHETIC-ONLY|\/cingcing-pilot/u);
    await eventually(() => f.live.store.snapshot().messages.find(m=>m.id===notice.data.uuid)?.status,
      (value) => value === "uncertain", "notice without a Feishu receipt stays unknown");
    assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n, 1);
    assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns").get().n, 0);
    assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state,"ended");
    await f.closeCurrent();
    await f.restart();
    await f.handlers.get("check")();
    assert.equal(f.pilotNotices.length, 1);
    return;
  }
  if (scenario === "panel-binding-changed") {
    const original = f.live.runtime.connections.get(project.id);
    f.live.runtime.connections.set(project.id, { ...original });
    try {
      const hidden = await status();
      assert.equal(hidden.state,"authorization_ended");
      assert.equal(Object.hasOwn(hidden,"userCode"),false);
      assert.equal(f.sql.prepare("SELECT count(*) AS n FROM managed_restricted_logins").get().n,1);
      assert.equal(f.sql.prepare("SELECT count(*) AS n FROM managed_turns").get().n,0);
    } finally { f.live.runtime.connections.set(project.id,original); }
    assert.equal((await status()).state, "authorization_ended");
    assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state,"ended");
    return;
  }
  if (scenario === "panel-original-cutoff") {
    const [cutoff] = f.authCutoffs;
    assert.ok(Number.isFinite(cutoff));
    const clock = t.mock.method(Date,"now",()=>cutoff-599999);
    try {
      const active = await status();
      assert.equal(active.state,"login");
      assert.equal(active.expiresAt,cutoff);
      assert.equal(active.expiresInMs,599999);
      clock.mock.mockImplementation(()=>cutoff);
      const expired = await status();
      assert.equal(expired.state,"login_expired");
      assert.equal(Object.hasOwn(expired,"userCode"),false);
    } finally {clock.mock.restore();}
    assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state,"ended");
    return;
  }
  const lab = scenario === "wire-lab" ? process.env.CINGCING_TEST_WIRE_LAB : null;
  const fault = lab && existsSync(join(lab, "fault")) ? readFileSync(join(lab, "fault"), "utf8") : null;
  const control = lab && existsSync(join(lab, "r9-control"));
  if (fault === "rollback") {
    const local = new DatabaseSync(join(f.domain.actualRoot,"conversations.sqlite"));
    try { local.exec("CREATE TRIGGER test_terminal_rollback BEFORE INSERT ON managed_results BEGIN SELECT RAISE(ABORT,'fixture'); END"); }
    finally { local.close(); }
  }
  writeFileSync(f.restrictedTrace + ".verified", "synthetic owner verified");
  if (lab) {
    const counts = () => ({...f.sql.prepare(`SELECT
      (SELECT count(*) FROM managed_turns WHERE submission_id IS NOT NULL) submissions,
      (SELECT count(*) FROM managed_receipts WHERE kind='accepted') accepted,
      (SELECT count(*) FROM managed_turns WHERE terminal_receipt IS NOT NULL) terminal,
      (SELECT count(*) FROM managed_results) results,
      (SELECT count(*) FROM managed_outbox) outbox,
      (SELECT count(*) FROM managed_deliveries WHERE state='sent') delivered`).get()});
    const earlyFault = ["unknown-before-ack", "malformed-before-ack"].includes(fault);
    if (!earlyFault) {
      await eventually(counts, c=>c.accepted===1, "durable native acceptance before held terminal");
      const accepted = f.sql.prepare(`
        SELECT t.provider_turn, d.source_key FROM managed_turns t
        JOIN managed_dispatches d ON d.session=t.session AND d.task=t.task AND d.message=t.message
        JOIN managed_receipts a ON a.session=t.session AND a.turn_id=t.id AND a.receipt=t.accept_receipt
        WHERE a.kind='accepted'`).get();
      const nativeTurn = JSON.parse(readFileSync(join(lab, "turn-1.reply"), "utf8")).frames
        .find(frame => frame.result?.turn)?.result.turn.id;
      assert.equal(accepted.provider_turn, nativeTurn);
      assert.equal(accepted.source_key, "observed-T1");
      const before = await status();
      assert.ok(["trial_processing","awaiting_receipt"].includes(before.state));
      assert.equal(Object.hasOwn(before,"prefix"),false);
      assert.equal(counts().terminal,0);
      writeFileSync(join(lab,"accepted-observed"),"");
    }
    if (control || fault) {
      const expected = control && fault !== "rollback" ? "provider_unavailable" : {
        eof:"accepted_transport_lost",unknown:"accepted_notification_unsupported",
        malformed:"accepted_protocol_invalid",rollback:"controller_callback_failed",
        "unknown-before-ack":"provider_unavailable", "malformed-before-ack":"provider_unavailable",
      }[fault];
      const read = () => f.sql.prepare("SELECT t.status,t.writer_held,d.code FROM managed_turns t JOIN managed_dispatches d ON t.task=d.task").get();
      const state = await eventually(read, r=>r?.status==="uncertain" && !!r.code, "original turn uncertain");
      assert.equal(state.code,expected);
      assert.equal(state.writer_held,1);
      if (fault !== "rollback") await eventually(()=>existsSync(join(lab,"late-terminal.json")), Boolean, "late native terminal held or ignored");
      const view = await status();
      assert.ok(["trial_processing","awaiting_receipt"].includes(view.state));
      if (view.state === "awaiting_receipt") assert.equal(view.round,1);
      assert.equal(Object.hasOwn(view,"prefix"),false);
      assert.deepEqual(counts(), {submissions:1,accepted:earlyFault ? 0 : 1,terminal:0,results:0,outbox:0,delivered:0});
      assert.equal(f.sdkCalls.length,priorSends);
      writeFileSync(join(lab,"retained.json"),JSON.stringify({...counts(),...state,panel:view.state,secondMarker:Object.hasOwn(view,"prefix")}));
      const ending = f.handlers.get("end-owner-pilot-input")(selection);
      (await stopReceipt.promise)();
      await ending;
      return;
    }
  }
  if (scenario === "collision") {
    const dispatch = f.live.store.snapshot().managedRuntimeRoutes.activations[0].sources[0].dispatchId;
    const result = await eventually(() => f.service.control("managedStatus", {dispatchId: dispatch}),
      (r) => ["failed", "uncertain", "blocked"].includes(r.state), "provider returned original thread");
    assert.equal(result.code, "session_conflict");
    const { ledger } = await f.handlers.get("inspect-owner-pilot")(selection);
    assert.deepEqual(ledger, { status: "observed", loginIntents: 1, submissions: 0,
      acceptedReceipts: 0, terminalReceipts: 0, inputs: [] });
    assert.equal(f.sql.prepare("SELECT count(*) n FROM owned_sessions").get().n, 0, result.state);
    assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n, 0);
    assert.equal(f.sdkCalls.length, priorSends);
    const trace = (await readFile(f.restrictedTrace, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(trace.filter((r) => r.method === "thread/start").length, 1);
    assert.equal(trace.some((r) => r.method === "turn/start"), false);
    assert.equal(f.counts.models, ordinaryCalls);
    assert.deepEqual(await f.handlers.get("end-owner-pilot-input")(selection), {state: "ended", ownerConnected: false});
    return;
  }
  await eventually(status, (v) => v.state === "ready" && v.round === 2, "first real sender receipt");
  if (scenario === "native-aba") {
    for (const id of [randomUUID(), threadId]) await f.claimed.transact((s) => {
      s.projects[0].nativeSessions.owner.anchor.providerId = id;
    });
    assert.equal((await status()).state, "authorization_ended");
    assert.equal((await status()).prefix, undefined);
    assert.deepEqual(await f.handlers.get("end-owner-pilot-input")(selection), { state: "ended", ownerConnected: false });
    return;
  }
  const slot2 = await status();
  assert.equal(slot2.ordinaryReplyTarget, "original-owner");
  assert.notEqual(slot2.prefix, slot.prefix);
  await f.ingress("observed-T1", slot.prefix + "\n" + body, { chatId: privateChatId, chatType: "p2p" });
  await f.ingress("observed-T2", slot2.prefix + "\nsecond selected prompt", { chatId: privateChatId, chatType: "p2p" });
  await eventually(status, (v) => v.state === "delivered", "second original Feishu receipt");
  const [row, second] = f.rows();
  assert.equal(second.external_message_id, `fixture-receipt-${priorSends + 2}`);
  assert.equal(row.session, second.session);
  assert.deepEqual(f.sdkCalls.slice(priorSends).map((r) => r.input.data.receive_id), [privateChatId, privateChatId]);
  assert.equal(f.counts.models, ordinaryCalls); // Neither selected input called OrcaAdapter.send.
  const sessions = f.sql.prepare("SELECT provider_session FROM owned_sessions").all();
  assert.equal(sessions.length, 1);
  assert.notEqual(sessions[0].provider_session, threadId);
  const rpc = (await readFile(f.restrictedTrace, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(rpc.filter((r) => r.method === "thread/start" && r.port !== "native-read").length, 1);
  assert.equal(rpc.filter((r) => r.method === "thread/resume" || r.method === "thread/fork").length, 0);
  assert.equal(rpc.filter((r) => r.method === "turn/start").length, 2);
  assert.equal(row.source_key, "observed-T1");
  assert.equal(row.external_message_id, `fixture-receipt-${priorSends + 1}`);
  const persisted = await readFile(f.live.store.file, "utf8");
  for (const privateField of [witness.userIdSha256, witness.workspaceId, witness.backendOrigin, challenge.userCode])
    assert.equal(persisted.includes(privateField), false);
  assert.equal(ownerTerminalState.reads ?? 0, priorTerminalReads);
  const ending = f.handlers.get("end-owner-pilot-input")(selection);
  const deliverReceipt = await Promise.race([stopReceipt.promise, ending.then(() => assert.fail("ended before original stop receipt"))]);
  deliverReceipt();
  assert.deepEqual(await ending, { state: "ended", ownerConnected: false });
  const after = f.live.store.snapshot();
  const binding = after.projects.find((p) => p.id === project.id);
  for (const key of ["id", "ownerId", "appId", "worktreeId", "workspacePath", "terminalHandle",
      "bindingRevision", "targets", "defaultTarget", "chatTargets", "nativeSessions"])
    assert.deepEqual(binding[key], oldBinding[key], key);
  for (const key of ["deliveries", "decisions"]) assert.deepEqual(after[key], before[key], key);
  const admission = (m) => m.kind === "owner-pilot-admission-notice";
  assert.deepEqual(after.messages.filter((m) => !admission(m)), before.messages.filter((m) => !admission(m)));
  const receipts = after.messages.filter(admission);
  assert.equal(receipts.length, 2);
  assert.ok(receipts.every((m) => m.status === "sent" && m.chatId === privateChatId && m.purpose === "reply"));
  assert.deepEqual(f.sql.prepare("SELECT state FROM managed_launches").all().map((r) => r.state), ["stopped"]);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_processes WHERE exit_receipt IS NULL").get().n, 0);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM owned_sessions WHERE state='released' AND stop_receipt IS NOT NULL").get().n, 1);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get().n, 0);
  await assert.rejects(fsPromises.stat(rpc[0].home), { code: "ENOENT" });
  if (scenario === "wire-lab") {
    const { ledger } = await f.handlers.get("inspect-owner-pilot")(selection);
    assert.equal(ledger.loginIntents, 1);
    assert.equal(ledger.submissions, 2);
    assert.equal(ledger.acceptedReceipts, 2);
    assert.equal(ledger.terminalReceipts, 2);
    assert.deepEqual(ledger.inputs.map(i => i.externalMessageId), [row.external_message_id, second.external_message_id]);
    const messages = f.sdkCalls.slice(priorSends).map(call => JSON.parse(call.input.data.content).text);
    assert.deepEqual(messages, ["local final 2", "local final 4"]);
    const ids = f.sql.prepare("SELECT provider_turn FROM managed_turns ORDER BY input_seq").all().map(r => r.provider_turn);
    const lab = JSON.parse(await readFile(join(process.env.CINGCING_TEST_WIRE_LAB, "result.json"), "utf8"));
    assert.deepEqual(ids, lab.turns);
    assert.deepEqual([row.state, second.state], ["sent","sent"]);
    const chain = f.sql.prepare(`
      SELECT d.source_key, t.provider_turn, t.accept_receipt, t.terminal_receipt,
             y.receipt_id, y.external_message_id
      FROM managed_dispatches d JOIN managed_turns t ON t.task=d.task AND t.session=d.session
      JOIN managed_receipts ar ON ar.receipt=t.accept_receipt AND ar.turn_id=t.id AND ar.session=t.session
      JOIN managed_receipts tr ON tr.receipt=t.terminal_receipt AND tr.turn_id=t.id AND tr.session=t.session
      JOIN managed_outbox o ON o.turn_id=t.id
      JOIN managed_deliveries y ON y.outbox_id=o.id AND y.dispatch=d.id
      WHERE t.status='completed' AND y.state='sent' ORDER BY t.input_seq`).all();
    assert.deepEqual(chain.map(r => r.provider_turn), ids);
    for (const field of ["accept_receipt","terminal_receipt","receipt_id","external_message_id"]) {
      assert.ok(chain.every(r => typeof r[field] === "string" && r[field].length));
      assert.notEqual(chain[0][field], chain[1][field]);
    }
    await writeFile(join(process.env.CINGCING_TEST_WIRE_LAB, "owner-ledger.json"),
      JSON.stringify({originalThread:sessions[0].provider_session,labThread:lab.thread,chain,
        loginIntents:ledger.loginIntents, releasedSessions:1, unconfirmedProcessExits:0}, null, 2));
    assert.notEqual(lab.thread, sessions[0].provider_session);
    assert.deepEqual(lab.actualMcpCalls, ["message_get", "conversation_read"]);
    t.diagnostic("One original session, two distinct lab provider turn IDs, two accepted/terminal/sent receipts, both child exits observed.");
  } else if (nativeLoginBoundary) assertNativeBoundaryTrace(rpc, f.sql, ["observed-T1", "observed-T2"]);
}
async function checkNativeSuccessor(t, f, live, selection, status, privateChatId, old, hold, release) {
  const { sql } = f;
  const source1 = "new-owner-message-one", source2 = "new-owner-message-two";
  const audience = {chatId: privateChatId, chatType: "p2p"};
  const predecessor = () => ({
    dispatch: sql.prepare("SELECT * FROM managed_dispatches WHERE id=?").get(old.id),
    task: sql.prepare("SELECT * FROM tasks WHERE id=?").get(old.task),
    message: sql.prepare("SELECT * FROM messages WHERE id=?").get(old.message),
    launch: sql.prepare("SELECT * FROM managed_launches WHERE enrollment=?").all(old.enrollment),
    processes: sql.prepare("SELECT p.* FROM managed_processes p JOIN managed_launches l ON l.id=p.launch WHERE l.enrollment=? ORDER BY role").all(old.enrollment),
    target: sql.prepare("SELECT * FROM managed_send_targets WHERE dispatch=?").get(old.id),
    lifecycle: sql.prepare("SELECT * FROM managed_enrollment_lifecycle WHERE enrollment=?").get(old.enrollment),
  });
  const baseline = predecessor();
  const coreEvidence = current => {
    const snapshot=current.store.snapshot();
    return {
      approval:snapshot.ownerPilotLedger,
      priorRoute:snapshot.managedRuntimeRoutes.activations.find(r=>r.enrollmentId===old.enrollment),
      projectSelection: snapshot.projects.map(({id,ownerId,appId,bindingRevision,defaultTarget,chatTargets,nativeSessions}) =>
        ({id,ownerId,appId,bindingRevision,defaultTarget,chatTargets,nativeSessions})),
      decisions: snapshot.decisions
    };
  };
  const originalCore=coreEvidence(live);
  const readPanel = () => f.handlers.get("inspect-owner-pilot")(selection);
  async function checkPanel(accepted, terminal, sent, sources) {
    const view = await readPanel();
    const inputs = sql.prepare(`
      SELECT d.source_key AS sourceKey, d.id AS dispatchId,
             y.receipt_id AS receiptId, y.external_message_id AS externalMessageId
      FROM managed_dispatches d JOIN managed_turns t ON t.session=d.session AND t.task=d.task
      LEFT JOIN managed_outbox o ON o.turn_id=t.id
      LEFT JOIN managed_deliveries y ON y.dispatch=d.id AND y.outbox_id=o.id AND y.state='sent'
      WHERE t.submission_id IS NOT NULL ORDER BY t.input_seq`).all().map(row=>({...row}));
    assert.deepEqual(inputs.map(r => r.sourceKey), sources);
    assert.equal(inputs.filter(r=>r.receiptId!==null && r.externalMessageId!==null).length,sent);
    assert.deepEqual(view.ledger,{status:"observed",loginIntents:1,submissions:sources.length,
      acceptedReceipts:accepted,terminalReceipts:terminal,inputs});
    assert.equal(view.successor.predecessorDispatchId,old.id);
    assert.equal(view.successor.predecessorSourceKey,old.source_key);
    assert.equal(view.successor.firstDispatchId,inputs[0].dispatchId);
    assert.equal(view.successor.firstSourceKey,source1);
    assert.equal(view.successor.operationId,sql.prepare("SELECT operation FROM managed_owner_successor_operations WHERE predecessor=? AND successor=?").get(old.id,inputs[0].dispatchId).operation);
    t.diagnostic(`Panel on the original ledger: 1 login, ${sources.length} submitted, ${accepted} accepted, ${terminal} terminal, ${sent} sent; predecessor reported separately.`);
  }
  const dispatches = () => sql.prepare("SELECT source_key FROM managed_dispatches ORDER BY rowid").all().map(r => r.source_key);
  const prepare = () => f.handlers.get("prepare-owner-pilot-successor")(selection);
  if (!live.runtime.contextJournal?.service)
    await f.handlers.get("context-service")({nodeExecutable:process.execPath, projectIds:[selection.projectId]});
  const offer = await prepare();
  assert.equal(offer.state, "ready");
  assert.equal(offer.remainingLogins, 1);
  assert.equal(offer.remainingModelSubmissions, 2);
  assert.equal(offer.maximumNewInputs, 2);
  assert.equal(offer.predecessorDispatchId, old.id);
  assert.equal((await prepare()).command, offer.command);
  const first = offer.command + "\nfirst new prompt";
  const outputBefore = f.sdkCalls.length, ordinaryBefore = f.counts.models;
  await f.ingress("not-the-owner", first, audience, {actorId:"OTHER-USER"});
  await f.ingress(old.source_key, first, audience, {eventId:"new-event-old-message"});
  await f.ingress("fresh-message-old-event", first, audience, {eventId:"event-" + old.source_key});
  assert.deepEqual(dispatches(), [old.source_key]);
  assert.equal(f.sdkCalls.length, outputBefore);
  assert.equal(f.counts.models, ordinaryBefore);
  hold();
  try {
    await Promise.all([
      f.ingress(source1, first, audience, {eventId:"new-owner-event-A"}),
      f.ingress(source1, first, audience, {eventId:"new-owner-event-B"}),
    ]);
    const challenge = await eventually(status, v => v.state === "login", "successor's original challenge");
    assert.ok(challenge.userCode);
    writeFileSync(f.restrictedTrace + ".verified", "synthetic owner completion");
    await eventually(() => f.sdkCalls.length, n => n === outputBefore + 1, "first send awaiting ACK");
    assert.equal(f.rows()[0].state, "sending");
    await checkPanel(1,1,0,[source1]);
    assert.equal((await status()).prefix, undefined);
    await f.ingress(source1, first, audience);
    await f.ingress("different-id-spent-opening-command", first, audience);
    assert.deepEqual(dispatches(), [old.source_key, source1]);
  } finally { release(); }
  const second = await eventually(status, v => v.state === "ready" && v.round === 2, "second marker after first sent receipt");
  assert.notEqual(second.prefix, offer.command);
  await f.ingress(source2, second.prefix + "\nsecond new prompt", audience);
  try {
    await eventually(() => sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n,
      n => n === 2, "second durable turn intent");
    assert.equal(sql.prepare("SELECT status FROM managed_turns WHERE message=(SELECT message FROM managed_dispatches WHERE source_key=?)").get(source2).status, "submitting");
    await checkPanel(1,1,1,[source1,source2]);
    assert.equal((await status()).prefix, undefined);
  } finally { writeFileSync(f.restrictedTrace + ".return-second","synthetic second response"); }
  await eventually(status, v => v.state === "delivered", "second sent receipt");
  await f.ingress(source2, second.prefix + "\nsecond new prompt", audience);
  await f.ingress("third-input", second.prefix + "\nnot admitted", audience);
  assert.deepEqual(dispatches(), [old.source_key, source1, source2]);
  const [one,two] = f.rows();
  const operations = sql.prepare("SELECT predecessor,successor,owner_source FROM managed_owner_successor_operations").all();
  assert.deepEqual(operations.map(r => [r.predecessor,r.successor,r.owner_source]), [[old.id,one.dispatch,source1]]);
  assert.equal(f.counts.models, ordinaryBefore);
  assert.equal(one.session, two.session);
  assert.equal(one.source_key, source1);
  assert.equal(two.source_key, source2);
  assert.equal(JSON.parse(one.input_json).current.body, "first new prompt");
  assert.equal(JSON.parse(two.input_json).current.body, "second new prompt");
  for (const [i,row] of [one,two].entries()) {
    assert.equal(row.external_message_id, "fixture-receipt-" + (outputBefore+i+1));
    assert.equal(f.sdkCalls[outputBefore+i].input.data.receive_id, privateChatId);
  }
  assert.equal(f.sdkCalls.length, outputBefore+2);
  const rpc = (await readFile(f.restrictedTrace,"utf8")).trim().split("\n").map(JSON.parse);
  const pid = rpc.find(r => r.method === "account/login/start").pid;
  assert.deepEqual(rpc.filter(r => r.pid !== pid).map(r => r.method), ["initialize"]);
  assertNativeBoundaryTrace(rpc.filter(r => r.pid === pid), sql, [source1,source2]);
  await checkPanel(2,2,2,[source1,source2]);
  await assertSharedSuccessorBudget(sql, join(f.base,"native-combined-budget.sqlite"));
  const missing = f.restrictedTrace + ".missing-operation-read";
  writeFileSync(missing, "fail only the linked-operation inspection");
  try {
    const unknown = await readPanel();
    assert.deepEqual(unknown.ledger, {status:"unknown"});
    assert.deepEqual(unknown.successor, {status:"unknown"});
    await fsPromises.access(missing + ".observed");
    t.diagnostic("Unreadable successor linkage returned unknown; the two durable submissions remained charged.");
    await assert.rejects(prepare());
    assert.equal(sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n, 2);
  } finally { await fsPromises.unlink(missing); }
  await checkPanel(2,2,2,[source1,source2]);
  assert.deepEqual(predecessor(), baseline);
  assert.equal((await f.handlers.get("end-owner-pilot-input")(selection)).state, "ended");
  assert.equal(sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get().n, 0);
  assert.equal(sql.prepare("SELECT count(*) n FROM managed_launches WHERE state='stopped' AND stop_receipt IS NOT NULL").get().n, 2);
  assert.equal(sql.prepare("SELECT count(*) n FROM managed_processes WHERE exit_receipt IS NOT NULL").get().n, 4);
  for (const home of new Set(rpc.map(r => r.home))) await assert.rejects(fsPromises.stat(home), {code:"ENOENT"});
  assert.deepEqual(predecessor(), baseline);
  await f.closeCurrent();
  const reopened = await f.restart({successor:true});
  if (!reopened.runtime.contextJournal?.service)
    await f.handlers.get("context-service")({nodeExecutable:process.execPath,projectIds:[selection.projectId]});
  await assert.rejects(prepare());
  await checkPanel(2,2,2,[source1,source2]);
  assert.deepEqual(coreEvidence(reopened),originalCore);
  assert.deepEqual(predecessor(),baseline);
  assert.deepEqual(dispatches(),[old.source_key,source1,source2]);
}

function assertNativeBoundaryTrace(rpc, sql, sources) {
  assert.deepEqual(rpc.filter(r => r.port === "native").map(r => r.method),
    ["initialize", "initialized", "config/read", "configRequirements/read", "config/read", "configRequirements/read", "config/read"]);
  const fixture = rpc.filter(r => r.port === "stand-in");
  assert.deepEqual(fixture.filter(r => r.method.startsWith("account/")).map(r => r.method),
    ["account/login/start", "account/read"]);
  assert.equal(fixture.filter(r => r.method === "thread/start").length, 1);
  const writes = fixture.filter(r => r.method === "turn/start");
  assert.deepEqual(writes.map(r => r.source), sources);
  const committed = sql.prepare(`
    SELECT d.id AS dispatch, t.submission_id AS submission, t.provider_turn AS providerTurn,
           ar.receipt AS accepted, tr.receipt AS terminal, o.id AS outbox, y.external_message_id AS external
    FROM managed_dispatches d JOIN managed_turns t ON t.session=d.session AND t.task=d.task AND t.message=d.message
    JOIN managed_receipts ar ON ar.turn_id=t.id AND ar.receipt=t.accept_receipt AND ar.session=t.session
    JOIN managed_receipts tr ON tr.turn_id=t.id AND tr.receipt=t.terminal_receipt AND tr.session=t.session
    JOIN managed_outbox o ON o.turn_id=t.id JOIN managed_deliveries y ON y.dispatch=d.id AND y.outbox_id=o.id
    WHERE t.status='completed' AND y.state='sent' ORDER BY o.seq`).all();
  assert.deepEqual(writes.map(r => [r.dispatch, r.submission]), committed.map(r => [r.dispatch, r.submission]));
  for (const key of ["accepted", "terminal", "providerTurn", "outbox", "external"])
    assert.equal(new Set(committed.map(r => r[key])).size, 2);
  assert.equal(sql.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n, 2);
  assert.equal(new Set(rpc.map(r => r.pid)).size, 1);
}
test("native v5 prelogin and the device-login stand-in complete two original owner receipts", t =>
  checkIndependentOwnerThread(t, "fresh", { nativeLoginBoundary: true }));
for (const scenario of ["charged-login","charged-turn"])
  test("native provider reply loss blocks a successor: " + scenario,t =>
    checkIndependentOwnerThread(t, scenario, {nativeLoginBoundary:true}));
test("two fresh successor DMs share the original budget and retain the old stopped failure", t =>
  checkIndependentOwnerThread(t, "prelogin-successor-native", { nativeLoginBoundary: true }));
test("a settled native prelogin failure keeps its original ledger and cannot reopen the consumed marker", t =>
  checkIndependentOwnerThread(t, "prelogin-unload", { nativeLoginBoundary: true }));
for (const scenario of ["fresh", "collision", "native-aba", "panel-original-cutoff", "panel-binding-changed", "panel-reconnect", "prelogin-stop", "prelogin-unload", "prelogin-successor"])
  test("owner panel observes the original native thread with disconnected PTY: " + scenario,
    (t) => checkIndependentOwnerThread(t, scenario));
for (const scenario of ["prelogin-successor-renew", "prelogin-successor-renew-lost-receipt", "prelogin-successor-renew-lost-login", "prelogin-successor-renew-after-open", "prelogin-successor-renew-repeat-open"])
  test("stopped R7 requires fresh login authority: " + scenario, t => checkIndependentOwnerThread(t, scenario));
for (const scenario of ["approval-before", "session-before", "feishu-before", "feishu-after", "approval-after", "session-after", "unrelated"])
  test("owner observation binding " + scenario, (t) => checkIndependentOwnerThread(t, "bind-" + scenario));

test("default assembly has no declaration and cannot use copied or unpinned fixture proof", async (t) => {
  const f = await setup(t, { executableDigest: "a".repeat(64) });
  assert.deepEqual(declarations(f), []);
  assert.throws(() => f.start(f.options, { service: { ...f.service } }), {
    code: "atomic_managed_unavailable",
  });
  assert.throws(() => f.start({ ...f.options, attachment: {} }), {
    code: "atomic_managed_unavailable",
  });
  assert.throws(() => f.start(f.options), {
    code: "atomic_managed_unavailable",
  });
  assert.deepEqual(declarations(f), []);
  assert.deepEqual(routeRequests(f), []);
  assert.deepEqual(await f.trace(), []);
});

for (const priorCount of [1, 64]) {
  const reason =
    priorCount === 1 ? "an existing selected audience" : "a full route ledger";
  test(
    reason + " refuses reserve without posting any authentication",
    async (t) => {
      const f = await setup(t);
      const { authorizationVersion: _, ...binding } = f.claimed.claimRoute(
        f.original,
      ).claim.binding;
      const prior = Array.from({ length: priorCount }, (_, n) => {
        const externalChatId = priorCount === 1 ? chatId : "other-" + n;
        return {
          ...binding,
          approvalId: "older-fixture-approval-" + n,
          activationId: "older-fixture-activation-" + n,
          sourceAudience: { externalChatId, chatType: "group" },
          scope: { ...binding.scope, channelId: "group:" + externalChatId },
          state: "activating",
          code: "activation_pending",
          enrollmentId: null,
          sources: [],
        };
      });
      await f.claimed.transact((state) => {
        state.managedRuntimeRoutes = { version: 1, activations: prior };
      });
      await assert.rejects(f.start(f.options), {
        code: "activation_unconfirmed",
      });
      assert.deepEqual(
        f.live.store.snapshot().managedRuntimeRoutes.activations,
        prior,
      );
      assert.deepEqual(declarations(f), []);
      assert.deepEqual(routeRequests(f), []);
    },
  );
}

test("lost original auth ACK leaves the fixture audience fenced through a real Main restart", async (t) => {
  const ack = deferred();
  const f = await setup(t, { withholdAuthAck: ack.resolve });
  const start = f.start(f.options);
  const advance = await ack.promise;
  const intent = f.live.store.snapshot().managedRuntimeRoutes?.activations[0];
  await f.ingress("before-ack", "original callback during declaration");
  await assert.rejects(start, {
    code: "policy_unavailable",
    outcome: "outcome_unknown",
  });
  advance(); // The exact late IPC observation cannot reopen the fenced attempt.
  await f.ingress("after-ack", "original callback after unknown");
  assert.throws(() => f.start(f.options), {
    code: "atomic_managed_unavailable",
  });
  assert.equal(declarations(f).length, 1);
  assert.deepEqual(routeRequests(f), []);
  assert.deepEqual(await f.trace(), []);
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 0);
  await f.handle.close();
  assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
  const restarted = await f.restart();
  assert.notEqual(restarted.runtime, f.live.runtime);
  await f.ingress("after-restart", "original callback after a real restart");
  assert.equal(
    f.counts.models,
    0,
    "selected audience cannot enter legacy after restart",
  );
  assert.equal(f.counts.sends, 0);
  assert.equal(intent.state, "activating");
  assert.equal(intent.enrollmentId, null);
  assert.deepEqual(intent.sources, []);
  assert.deepEqual(
    restarted.store.snapshot().managedRuntimeRoutes.activations,
    [intent],
  );
  await f.ingress("unrelated-after-restart", "legacy audience still routes", {
    chatId: "FAKE-ORIGINAL",
    chatType: "p2p",
  });
  assert.equal(
    f.counts.models,
    1,
    "the persisted fence matches the selected chat",
  );
});

test("observed original Store facade ABA invalidates the pending ACK and prevents Runtime activation", async (t) => {
  const ack = deferred();
  const f = await setup(t, { withholdAuthAck: ack.resolve });
  const start = f.start(f.options);
  const advance = await ack.promise;
  const originalStore = f.live.runtime.store;
  f.live.runtime.store = {};
  try {
    assert.throws(() => f.claimed.snapshot(), {
      code: "atomic_managed_unavailable",
    });
  } finally {
    f.live.runtime.store = originalStore;
    advance();
  }
  await assert.rejects(start, { code: "atomic_managed_unavailable" });
  await f.ingress("after-aba", "original callback after facade ABA");
  assert.deepEqual(routeRequests(f), []);
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 0);
  assert.deepEqual(await f.trace(), []);
});

test("retired original attachment cannot start a declaration", async (t) => {
  const f = await setup(t);
  await f.original.relay.retire({
    attachment: f.original.attachment,
    reason: "operator_stop",
  });
  assert.throws(() => f.start(f.options), { code: "AUTHORITY_CHANGED" });
  assert.deepEqual(declarations(f), []);
  assert.deepEqual(routeRequests(f), []);
  assert.deepEqual(await f.trace(), []);
});

test("Main close fences original admission and joins the physical worker plus a held parent challenge", async (t) => {
  const callbackEntered = deferred(),
    callbackFinished = deferred();
  const f = await setup(t, { mode: "worker-hold-login" });
  let returned = false;
  try {
    assert.equal(
      (
        await f.start({
          ...f.options,
          onChallenge() {
            callbackEntered.resolve();
            return callbackFinished.promise;
          },
        })
      ).state,
      "enabled",
    );
    await f.ingress("held", "current body");
    await callbackEntered.promise;
    const close = f.handle.close().then(() => {
      returned = true;
    });
    assert.throws(() => f.claimed.snapshot(), {
      code: "atomic_cleanup_unconfirmed",
    });
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    assert.equal(returned, false);
    assert.equal(
      (await f.trace()).filter((frame) => frame.method === "thread/start")
        .length,
      0,
    );
    assert.deepEqual(f.rows(), []);
    callbackFinished.resolve();
    await close;
    assert.equal(returned, true);
    assert.equal(f.counts.models, 0);
    assert.equal(f.counts.sends, 0);
  } finally {
    callbackFinished.resolve();
  }
});

async function addForeignWitness(f, { channelId, kind, agentId, label }) {
  const projectId = f.approval.scope.projectId;
  await f.service.control("registerAgent", { projectId, agentId });
  await f.service.control("registerChannel", {
    projectId,
    channelId,
    kind,
    mainAgentId: agentId,
  });
  const receipt = await f.service.control("append", {
    scope: { projectId, channelId, agentId },
    input: {
      sourceKey: "fixture-" + label,
      targetAgentId: agentId,
      actorId: "SYNTHETIC-FOREIGN-ACTOR",
      body: "PRIVATE_FIXTURE_" + label,
    },
  });
  assert.equal(receipt.duplicate, false);
  return receipt.messageId;
}

async function observedProviderInput(f) {
  const trace = await readFile(
    join(f.workspace, ".interactive-trace.jsonl"),
    "utf8",
  );
  return trace
    .trimEnd()
    .split("\n")
    .map((line) => ({
      frame: JSON.parse(line),
      bytes: Buffer.byteLength(line + "\n"),
    }));
}

async function exerciseStoredHistory(t, count) {
  const f = await setup(t, { historyFixture: true });
  assert.equal((await f.start(f.options)).state, "enabled");
  // Use a genuine router scope: even trusted ordinary append cannot inject
  // same-audience rows now that the existing pilot has claimed it.
  await assert.rejects(
    f.service.control("append", {
      scope: { ...f.approval.scope, agentId: f.routerAgent },
      input: {
        sourceKey: "history-admission-probe",
        targetAgentId: "owner",
        actorId: "FAKE-OWNER",
        body: "synthetic history outside the fixture seed",
      },
    }),
    { code: "activation_claimed" },
  );
  const { first, second, peerId, peerSeq } = await f.historyEvidence(
    "seed",
    count,
  );
  const otherGroupId = await addForeignWitness(f, {
    channelId: "group:fixture-other-group",
    kind: "group",
    agentId: "owner",
    label: "other-group",
  });
  const privateId = await addForeignWitness(f, {
    channelId: "private:fixture-private",
    kind: "private",
    agentId: "owner",
    label: "private",
  });
  await writeFile(
    join(f.workspace, ".prompt-history-mcp-plan.json"),
    JSON.stringify({
      ownId: first.id,
      ownSeq: first.seq,
      foreignAgentId: peerId,
      foreignAgentSeq: peerSeq,
      otherGroupId,
      privateId,
    }),
    { flag: "wx", mode: 0o600 },
  );

  const firstCurrent = "  current T1 only  ";
  const secondCurrent = "  current T2 only — 汉  ";
  await f.ingress("history-T1", firstCurrent);
  await eventually(
    () => f.historyEvidence("observe"),
    ({ deliveries }) =>
      deliveries.length === 1 && deliveries[0].state === "sent",
    "first historical-context turn terminal",
  );
  await f.ingress("history-T2", secondCurrent);
  const ledger = await eventually(
    () => f.historyEvidence("observe"),
    ({ deliveries }) =>
      deliveries.length === 2 &&
      deliveries.every((row) => row.state === "sent"),
    "second historical-context turn terminal",
  );
  assert.equal(ledger.seededMessages, count);
  assert.equal(ledger.selectedMessages, count + 2);
  assert.deepEqual(ledger.dispatches, ["history-T1", "history-T2"]);
  assert.equal(ledger.sent, 2);
  assert.ok(ledger.deliveries.every((row) => row.attemptId && row.receiptId));
  assert.notEqual(
    ledger.deliveries[0].receiptId,
    ledger.deliveries[1].receiptId,
  );
  assert.deepEqual(
    ledger.deliveries.map(({ sourceKey, providerTurn, state }) => ({
      sourceKey,
      providerTurn,
      state,
    })),
    [
      {
        sourceKey: "history-T1",
        providerTurn: "turn-1",
        state: "sent",
      },
      {
        sourceKey: "history-T2",
        providerTurn: "turn-2",
        state: "sent",
      },
    ],
  );
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 2);

  const trace = await observedProviderInput(f);
  const methods = trace.map(({ frame }) => frame.method);
  assert.equal(
    methods.filter((method) => method === "account/login/start").length,
    1,
  );
  assert.equal(f.challenges.length, 1);
  assert.equal(methods.filter((method) => method === "thread/start").length, 1);
  assert.deepEqual(
    trace
      .filter(({ frame }) => frame.params?.developerInstructions)
      .map(({ frame }) => frame.params.developerInstructions),
    ["Read only the current authorized conversation."],
  );
  const requests = trace.filter(({ frame }) => frame.method === "turn/start");
  assert.deepEqual(
    ledger.turnWireBytes,
    requests.map(({ bytes }) => bytes),
  );
  assert.deepEqual(
    requests.map(({ frame }) => frame.params.threadId),
    ["owned-thread", "owned-thread"],
  );
  for (const request of requests) {
    assert.equal(request.frame.params.input.length, 1);
    assert(
      request.bytes < 1024,
      "current envelope stays below 1 KiB in this fixture",
    );
    assert.doesNotMatch(
      request.frame.params.input[0].text,
      /(?:HISTORICAL|PRIVATE)_/u,
    );
  }
  const one = JSON.parse(requests[0].frame.params.input[0].text);
  const two = JSON.parse(requests[1].frame.params.input[0].text);
  assert.equal(one.current.body, firstCurrent);
  assert.equal(two.current.body, secondCurrent);
  assert(!JSON.stringify(requests[1].frame).includes(firstCurrent.trim()));
  assert.deepEqual(two.references, []);
  assert.deepEqual(one.references, []);
  for (const [index, envelope] of [one, two].entries()) {
    assert.equal(
      envelope.current.messageId,
      ledger.deliveries[index].messageId,
    );
    assert.equal(envelope.current.seq, ledger.deliveries[index].seq);
  }

  const { turnId, results } = JSON.parse(
    await readFile(
      join(f.workspace, ".prompt-history-mcp-results.json"),
      "utf8",
    ),
  );
  assert.equal(turnId, "turn-2");
  assert.deepEqual(
    results.map(({ name }) => name),
    [
      "conversation_read",
      "message_get",
      "conversation_read",
      "conversation_read",
      "conversation_read",
      "message_get",
      "message_get",
      "message_get",
      "message_get",
    ],
  );
  const [
    page,
    original,
    continued,
    afterPeer,
    peerPage,
    peerLookup,
    deniedAgent,
    deniedGroup,
    deniedPrivate,
  ] = results.map(({ result }) => result);
  for (const result of [page, original, continued, afterPeer])
    assert(!result.isError);
  const { items, nextAfter, hasMore } = page.structuredContent;
  assert(Buffer.byteLength(page.content[0].text) <= 4096);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, first.id);
  assert.equal(items[0].body, null);
  assert.equal(items[0].bodyBytes, Buffer.byteLength(first.body));
  assert.equal(items[0].needsRead, true);
  assert.equal(nextAfter, first.seq);
  assert.equal(hasMore, true);
  assert.equal(original.structuredContent.id, first.id);
  assert.equal(original.structuredContent.body, first.body);
  assert.equal(original.structuredContent.agent, "owner");
  assert.equal(continued.structuredContent.items.length, 2);
  assert.equal(continued.structuredContent.items[0].id, second.id);
  assert.equal(continued.structuredContent.items[0].body, second.body);
  assert(continued.structuredContent.nextAfter > first.seq);
  assert.deepEqual(
    afterPeer.structuredContent.items.map(({ id, body, agent }) => ({
      id,
      body,
      agent,
    })),
    [
      { id: one.current.messageId, body: firstCurrent, agent: "owner" },
      { id: two.current.messageId, body: secondCurrent, agent: "owner" },
    ],
  );
  assert(!JSON.stringify(afterPeer).includes(peerId));

  for (const result of [
    peerPage,
    peerLookup,
    deniedAgent,
    deniedGroup,
    deniedPrivate,
  ]) {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(result), /(?:HISTORICAL|PRIVATE)_/u);
    assert.match(result.content[0].text, /outside the authorized scope/u);
  }
  await f.handle.close();
  assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
  return {
    sequences: [one.current.seq, two.current.seq],
    body: two.current.body,
    bytes: ledger.turnWireBytes,
  };
}

test(
  "100 and 1000 own historical records keep original Main turn input bounded and real MCP scoped",
  { timeout: 20000 },
  async (t) => {
    const measurements = [];
    for (const count of [100, 1000]) {
      const evidence = await exerciseStoredHistory(t, count);
      t.diagnostic(
        JSON.stringify({
          history: count,
          turnRequestBytes: evidence.bytes,
          turnSequences: evidence.sequences,
        }),
      );
      measurements.push(evidence);
    }
    const [small, large] = measurements;
    assert.equal(large.body, small.body);
    // Only the decimal sequence field grows by one digit across these profiles.
    for (const index of [0, 1]) {
      const encodingDelta =
        String(large.sequences[index]).length -
        String(small.sequences[index]).length;
      assert.equal(encodingDelta, 1);
      assert.equal(large.bytes[index] - small.bytes[index], encodingDelta);
    }
  },
);

const overLimitBody = "汉".repeat(45_000);
function inputLimitSources(f, state = f.live.store.snapshot()) {
  const activation = state.managedRuntimeRoutes.activations[0];
  return activation.sources.map((source) => ({
    ...source,
    inputLimitNotice: state.managedInputLimitNotices?.find(
      (notice) =>
        notice.activationId === activation.activationId &&
        notice.sourceKey === source.sourceKey,
    ),
  }));
}

test("over-cap canonical ingress sends one durable refusal to the original Feishu chat", async (t) => {
  let beforeSend;
  const f = await setup(t, {
    historyFixture: true,
    async sdkReply() {
      beforeSend = inputLimitSources(
        f,
        JSON.parse(await readFile(f.live.store.file, "utf8")),
      )[0];
      return { code: 0, data: { message_id: "fixture-receipt-1" } };
    },
  });
  assert.equal((await f.start(f.options)).state, "enabled");
  const body = overLimitBody;
  await f.ingress("overlong-current", body);
  const [source] =
    f.live.store.snapshot().managedRuntimeRoutes.activations[0].sources;
  assert.equal(source.sourceKey, "overlong-current");
  assert.equal(source.code, "input_limit");
  assert.equal(source.state, "blocked");
  assert.equal(source.dispatchId, null);
  assert.deepEqual(await f.trace(), []);
  const ledger = await f.historyEvidence("observe");
  assert.equal(ledger.selectedMessages, 0);
  assert.deepEqual(ledger.dispatches, []);
  assert.deepEqual(ledger.deliveries, []);
  assert.deepEqual(ledger.turnWireBytes, []);
  const [notice] = await eventually(
    () => inputLimitSources(f),
    (sources) => sources[0]?.inputLimitNotice?.state === "sent",
    "durable mobile refusal",
  );
  assert.equal(notice.inputLimitNotice.externalMessageId, "fixture-receipt-1");
  assert.equal(beforeSend.inputDigest, notice.inputDigest);
  assert.equal(beforeSend.inputLimitNotice.id, notice.inputLimitNotice.id);
  assert.equal(beforeSend.inputLimitNotice.state, "sending");
  assert.equal(f.counts.sends, 1);
  const [{ input }] = f.sdkCalls;
  assert.deepEqual(input.params, { receive_id_type: "chat_id" });
  assert.equal(input.data.receive_id, chatId);
  assert.equal(input.data.uuid, notice.inputLimitNotice.id);
  const { text } = JSON.parse(input.data.content);
  assert.match(text, /未提交给 Agent/u);
  assert.match(text, /原文仍在飞书/u);
  assert.match(text, /缩短后重新发送/u);
  assert(!JSON.stringify(f.live.store.snapshot()).includes(body));
  await f.ingress("overlong-current", body);
  assert.equal(f.counts.sends, 1);
  assert.equal(f.counts.models, 0);
  assert.deepEqual(
    f.forkFrames.filter((frame) => frame.channel === MANAGED_OUTBOUND_CHANNEL),
    [],
  );
  await f.handle.close();
  const reopened = await f.restart();
  await f.ingress("overlong-current", body);
  assert.equal(f.counts.sends, 1);
  assert.equal(f.counts.models, 0);
  assert.deepEqual(inputLimitSources(f, reopened.store.snapshot()), [notice]);
});

test("input-limit feedback consumes the same two original source slots", async (t) => {
  const f = await setup(t, { historyFixture: true });
  assert.equal((await f.start(f.options)).state, "enabled");
  for (const [index, key] of ["over-cap-one", "over-cap-two"].entries()) {
    await f.ingress(key, overLimitBody);
    await eventually(
      () => inputLimitSources(f),
      (rows) => rows[index]?.inputLimitNotice?.state === "sent",
      "original feedback terminal",
    );
  }
  await f.ingress("over-cap-three", overLimitBody);
  const sources = inputLimitSources(f);
  assert.deepEqual(
    sources.map((row) => row.sourceKey),
    ["over-cap-one", "over-cap-two"],
  );
  assert.equal(
    f.live.store.snapshot().managedRuntimeRoutes.activations[0].code,
    "capacity_exhausted",
  );
  assert.equal(f.counts.sends, 2);
  assert.equal(f.counts.models, 0);
});

test("input-limit refusal uses the original p2p chat rather than the owner's open ID", async (t) => {
  const f = await setup(t, { pilotChatType: "p2p" });
  assert.equal((await f.start(f.options)).state, "enabled");
  await f.ingress("over-private", overLimitBody);
  await eventually(
    () => inputLimitSources(f),
    (rows) => rows[0]?.inputLimitNotice?.state === "sent",
    "original private refusal receipt",
  );
  assert.equal(f.counts.sends, 1);
  assert.equal(f.sdkCalls[0].input.params.receive_id_type, "chat_id");
  assert.equal(f.sdkCalls[0].input.data.receive_id, chatId);
  assert.equal(f.counts.models, 0);
});

test("a late original refusal receipt settles the same notice after public timeout and close", async (t) => {
  const reply = deferred();
  t.after(() =>
    reply.resolve({ code: 0, data: { message_id: "fixture-cleanup" } }),
  );
  const f = await setup(t, { sdkReply: () => reply.promise });
  assert.equal((await f.start(f.options)).state, "enabled");
  const set = globalThis.setTimeout;
  const pause = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    set(fn, ms === 20000 ? 100 : ms, ...args),
  );
  try {
    await f.ingress("over-timeout", overLimitBody);
    await f.ingress("over-timeout", overLimitBody);
    const [unknown] = await eventually(
      () => inputLimitSources(f),
      (rows) => rows[0]?.inputLimitNotice?.state === "uncertain",
      "public send timed out while native work still owned",
    );
    assert.equal(f.counts.sends, 1);
    assert.equal(unknown.inputLimitNotice.externalMessageId, null);
    let finished = false;
    const closing = f.handle.close().then(() => {
      finished = true;
    });
    await f.physicalClose.promise;
    assert.equal(finished, false);
    reply.resolve({ code: 0, data: { message_id: "actual-late-refusal" } });
    await closing;
    const [final] = inputLimitSources(f);
    assert.deepEqual(final.inputLimitNotice, {
      ...unknown.inputLimitNotice,
      state: "sent",
      externalMessageId: "actual-late-refusal",
    });
    assert.equal(f.counts.sends, 1);
  } finally {
    pause.mock.restore();
    reply.resolve({ code: 0, data: { message_id: "fixture-cleanup" } });
  }
});

test("input-limit missing receipt stays uncertain across real restart without retry", async (t) => {
  const f = await setup(t, { sdkReply: async () => ({ code: 0, data: {} }) });
  assert.equal((await f.start(f.options)).state, "enabled");
  await f.ingress("over-missing-receipt", overLimitBody);
  const [unknown] = await eventually(
    () => inputLimitSources(f),
    (rows) => rows[0]?.inputLimitNotice?.state === "uncertain",
    "transport without an original receipt",
  );
  assert.equal(unknown.inputLimitNotice.externalMessageId, null);
  await f.handle.close();
  const restarted = await f.restart();
  await f.ingress("over-missing-receipt", overLimitBody);
  assert.deepEqual(inputLimitSources(f, restarted.store.snapshot()), [unknown]);
  assert.equal(f.counts.sends, 1);
  assert.equal(f.counts.models, 0);
});

for (const action of [
  "close reentry",
  "A2 retirement",
  "credential epoch rotation",
]) {
  test(
    "original input-limit refusal is fenced by " +
      action +
      " during SDK lookup",
    async (t) => {
      const f = await setup(t);
      assert.equal((await f.start(f.options)).state, "enabled");
      const message = f.clients[0].im.message;
      const create = message.create;
      const touched = deferred();
      let effect;
      Object.defineProperty(message, "create", {
        get() {
          if (!effect) {
            if (action === "close reentry") effect = f.handle.close();
            if (action === "A2 retirement")
              effect = f.original.relay.retire({
                attachment: f.original.attachment,
                reason: "closed",
              });
            if (action === "credential epoch rotation")
              effect = f.live.runtime.secrets.set("app:p", "FAKE-APP-SECRET");
            touched.resolve();
          }
          return create;
        },
      });
      await f.ingress("over-guard", overLimitBody);
      await touched.promise;
      await effect;
      await eventually(
        () => inputLimitSources(f),
        (rows) => rows[0]?.inputLimitNotice?.state === "not_sent",
        "exact predispatch refusal",
      );
      assert.equal(f.counts.sends, 0);
      assert.equal(f.counts.models, 0);
    },
  );
}

test("the same input-limit source with different original text cannot create a second refusal", async (t) => {
  const different = overLimitBody + "異";
  const rejected = deferred();
  const f = await setup(t, {
    onIngressResult(event, result) {
      if (event.text === different) rejected.resolve(result);
    },
  });
  assert.equal((await f.start(f.options)).state, "enabled");
  await f.ingress("over-conflict", overLimitBody);
  const [original] = await eventually(
    () => inputLimitSources(f),
    (rows) => rows[0]?.inputLimitNotice?.state === "sent",
    "first refusal",
  );
  await f.ingress("over-conflict", different, undefined, {
    waitForAck: false,
  });
  await eventually(
    () => rejected.promise,
    (result) => result === "rejected",
    "exact conflicting original callback refusal",
  );
  assert.deepEqual(inputLimitSources(f), [original]);
  assert.equal(f.counts.sends, 1);
});

test("original refusal is fenced by committed Runtime attempt ABA during credential admission", async (t) => {
  const f = await setup(t);
  assert.equal((await f.start(f.options)).state, "enabled");
  const message = f.clients[0].im.message;
  const create = message.create;
  let hold = false;
  Object.defineProperty(message, "create", {
    get() {
      hold = true;
      return create;
    },
  });
  const path = join(f.domain.namespaceRoot, "credential-intents.json");
  const entered = deferred(),
    release = deferred();
  const lstat = fsPromises.lstat;
  const mock = t.mock.method(
    fsPromises,
    "lstat",
    async (candidate, ...options) => {
      if (hold && candidate === path) {
        hold = false;
        entered.resolve();
        await release.promise;
      }
      return lstat(candidate, ...options);
    },
  );
  try {
    await f.ingress("over-attempt-aba", overLimitBody);
    await entered.promise;
    const previous =
      f.live.store.snapshot().projects[0].componentHealth.transport.generation;
    for (const generation of [previous + 1, previous])
      await f.claimed.transact((draft) => {
        draft.projects[0].componentHealth.transport.generation = generation;
      });
    release.resolve();
    await eventually(
      () => inputLimitSources(f),
      (rows) => rows[0]?.inputLimitNotice?.state === "not_sent",
      "original attempt denied after ABA",
    );
    assert.equal(f.counts.sends, 0);
  } finally {
    release.resolve();
    mock.mock.restore();
  }
});

const noticeFault = process.env.CINGCING_TEST_INPUT_LIMIT_WRITE;
const noticeFaultCase = "isolated original input-limit publication fault";
if (noticeFault) {
  test(noticeFaultCase, { timeout: 10000 }, async (t) => {
    assert(["queued", "sending", "sent"].includes(noticeFault));
    const f = await setup(t, { retainedFailureFixture: true });
    assert.equal((await f.start(f.options)).state, "enabled");
    const triggered = deferred();
    const rename = fsPromises.rename;
    let faulted = false;
    const mock = t.mock.method(
      fsPromises,
      "rename",
      async (source, destination) => {
        if (!faulted && destination === f.live.store.file) {
          const draft = JSON.parse(await readFile(source, "utf8"));
          const notice = draft.managedInputLimitNotices?.[0];
          if (notice?.state === noticeFault) {
            faulted = true;
            if (noticeFault === "sending") await rename(source, destination);
            triggered.resolve();
            throw Error("controlled notice publication failure");
          }
        }
        return rename(source, destination);
      },
    );
    syncBuiltinESMExports();
    try {
      await f.ingress("over-publication-fault", overLimitBody, undefined, {
        waitForAck: false,
      });
      await triggered.promise;
      await assert.rejects(f.handle.close());
      const disk = JSON.parse(await readFile(f.live.store.file, "utf8"));
      const durable = disk.managedInputLimitNotices?.[0];
      if (noticeFault === "queued") assert.equal(durable, undefined);
      else assert.equal(durable.state, "sending");
      assert.equal(f.counts.sends, noticeFault === "sent" ? 1 : 0);
      assert.equal(f.counts.models, 0);
      assert.deepEqual(
        f.forkFrames.filter(
          (frame) => frame.channel === MANAGED_OUTBOUND_CHANNEL,
        ),
        [],
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
      if (f.child.connected) {
        const exited = once(f.child, "exit");
        f.child.disconnect();
        await exited;
      }
    }
  });
} else {
  for (const phase of ["queued", "sending", "sent"]) {
    test(
      "original input-limit refusal retains evidence when " +
        phase +
        " publication fails",
      { timeout: 16000 },
      async (t) => {
        const base = await fsPromises.mkdtemp(
          join(tmpdir(), "input-limit-write-fault-"),
        );
        t.after(() => fsPromises.rm(base, { recursive: true, force: true }));
        await promisify(childProcess.execFile)(
          process.execPath,
          [
            "--test",
            "--test-force-exit",
            "--test-name-pattern=^" + noticeFaultCase + "$",
            fileURLToPath(import.meta.url),
          ],
          {
            timeout: 14000,
            maxBuffer: 16384,
            env: {
              PATH: dirname(process.execPath) + ":/usr/bin:/bin",
              TMPDIR: base,
              CINGCING_TEST_INPUT_LIMIT_WRITE: phase,
            },
          },
        );
      },
    );
  }
}

test(
  "both Context close gates refuse an automatic held request and Main joins its exact late receipt",
  { timeout: 16000 },
  async (t) => {
    const reply = deferred();
    t.after(() =>
      reply.resolve({ code: 0, data: { message_id: "fixture-cleanup" } }),
    );
    const f = await setup(t, { sdkReply: () => reply.promise });
    assert.equal((await f.start(f.options)).state, "enabled");
    await f.ingress("close-T1", "current request before stop");
    await eventually(
      () => f.sdkCalls.length,
      (n) => n === 1,
      "automatic SDK ownership",
    );
    assert.equal(f.rows()[0].state, "sending");
    await assert.rejects(f.rawService.close(), {
      code: "sender_cleanup_unconfirmed",
    });
    await assert.rejects(f.rawService.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    await f.original.relay.retire({
      attachment: f.original.attachment,
      reason: "closed",
    });
    const closing = f.handle.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.closePosts.length, 0);
    assert.equal(f.child.connected, true);
    reply.resolve({
      code: 0,
      data: { message_id: "fixture-receipt-after-stop" },
    });
    await closing;
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    assert.equal(f.rows()[0].state, "sent");
    assert.equal(f.rows()[0].external_message_id, "fixture-receipt-after-stop");
    assert.equal(f.closePosts.length, 1);
    assert.equal(f.counts.sends, 1);
  },
);

test(
  "scoped stop keeps a real entered C2 send and its original receipt without closing the fork",
  { timeout: 32000 },
  async (t) => {
    const reply = deferred();
    t.after(() => reply.resolve({
      code: 0, data: { message_id: "scoped-fixture-cleanup" },
    }));
    const f = await setup(t, { sdkReply: () => reply.promise });
    // Observe the actual internal constructor result without replacing the
    // route, Main callers, Store, or any proof it captured.
    let route;
    const freeze = Object.freeze;
    const observe = t.mock.method(Object, "freeze", (value) => {
      if (
        value &&
        typeof value === "object" &&
        Object.keys(value).join(",") === "reserve,activate,close,drain"
      ) route = value;
      return freeze(value);
    });
    try {
      assert.equal((await f.start(f.options)).state, "enabled");
    } finally {
      observe.mock.restore();
    }
    assert.ok(route);
    await f.ingress("stop-held-T1", "source before scoped stop");
    await eventually(
      () => f.sdkCalls.length, (n) => n === 1, "first original C2 REST entry",
    );
    const sending = f.rows()[0];
    assert.equal(sending.state, "sending");
    const before = f.live.store.snapshot().projects[0].componentHealth.transport;
    const connection = f.live.runtime.connections.get("p");
    const closing = route.close();
    assert.equal(route.close(), closing);
    await closing;
    assert.equal(f.closePosts.length, 0);
    assert.equal(f.child.connected, true);
    const state = f.live.store.snapshot();
    assert.equal(state.projects[0].connectionStatus, "connected");
    assert.equal(state.projects[0].componentHealth.transport.generation, before.generation);
    assert.equal(f.live.runtime.connections.get("p"), connection);
    assert.equal(state.managedAuthorityFence, undefined);
    assert.equal(state.managedRuntimeRoutes.activations[0].code, "closed");
    assert.equal(f.forkFrames.filter(
      (frame) => frame.channel === AUTHORITY_CHANNEL && frame.action === "retire",
    ).length, 1);
    await f.ingress("stop-held-T2", "no new dispatch after scoped stop");
    assert.equal(f.rows().length, 1);
    reply.resolve({ code: 0, data: { message_id: "scoped-original-receipt" } });
    const rows = await eventually(
      f.rows, ([row]) => row?.state === "sent", "original C2 receipt",
    );
    assert.equal(rows[0].outbox_id, sending.outbox_id);
    assert.equal(rows[0].external_message_id, "scoped-original-receipt");
    assert.equal(f.sdkCalls.length, 1);
    assert.deepEqual(
      f.forkFrames.filter((frame) => frame.channel === MANAGED_OUTBOUND_CHANNEL)
        .map((frame) => frame.action),
      ["prepare", "begin", "complete"],
    );
  },
);

test(
  "retirement fences the original buffered readiness without a second registration",
  { timeout: 16000 },
  async (t) => {
    const notice = deferred();
    const f = await setup(t, {
      onOutboundReady(_packet, deliver) {
        notice.resolve(deliver);
      },
    });
    assert.equal((await f.start(f.options)).state, "enabled");
    await f.ingress("retire-T1", "accepted before original ready notice");
    const deliver = await notice.promise;
    assert.equal(f.rows()[0].state, "pending");
    await f.ingress("retire-T1", "accepted before original ready notice");
    await f.original.relay.retire({
      attachment: f.original.attachment,
      reason: "closed",
    });
    deliver();
    deliver();
    await f.handle.close();
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    assert.equal(f.counts.sends, 0);
    assert.equal(f.rows()[0].state, "pending");
    assert.equal(
      f.forkFrames.some((frame) => frame.action === "begin"),
      false,
    );
    assert.equal(
      routeRequests(f).filter((frame) => frame.action === "dispatch").length,
      1,
    );
  },
);

const unknownOwnerCase =
  "automatic unknown-source hold in its own fixture process";
if (process.env.CINGCING_TEST_AUTOMATIC_UNKNOWN === "1") {
  test(unknownOwnerCase, { timeout: 12000 }, async (t) => {
    let thenCalls = 0;
    const f = await setup(t, {
      retainedFailureFixture: true,
      sdkReply: () => ({
        then() {
          thenCalls++;
        },
      }),
    });
    try {
      assert.equal((await f.start(f.options)).state, "enabled");
      await f.ingress("unknown-T1", "controlled unsupported native source");
      await eventually(
        f.rows,
        (rows) => rows[0]?.state === "uncertain",
        "owned native refusal keeps the exact attempt",
      );
      await assert.rejects(f.handle.close(), {
        code: "owner_cleanup_unconfirmed",
      });
      await assert.rejects(f.rawService.close(), {
        code: "sender_cleanup_unconfirmed",
      });
      await assert.rejects(f.rawService.control("close"), {
        code: "sender_cleanup_unconfirmed",
      });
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
      assert.equal(f.counts.sends, 1);
      assert.equal(thenCalls, 0);
      assert.equal(f.closePosts.length, 0);
      assert.equal(f.child.connected, true);
    } finally {
      // Teardown of this deliberately retained fixture is not normal shutdown.
      if (f.child.connected) {
        const exited = once(f.child, "exit");
        f.child.disconnect();
        await exited;
      }
    }
  });
} else {
  test(
    "automatic unsupported SDK work retains the actual Owner and Context before teardown",
    { timeout: 18000 },
    async (t) => {
      const base = await fsPromises.mkdtemp(
        join(tmpdir(), "cingcing-automatic-unknown-test-"),
      );
      t.after(() => fsPromises.rm(base, { recursive: true, force: true }));
      const executable = fileURLToPath(import.meta.url);
      const { stdout } = await promisify(childProcess.execFile)(
        process.execPath,
        [
          "--test",
          "--test-force-exit",
          "--test-name-pattern=^" + unknownOwnerCase + "$",
          executable,
        ],
        {
          timeout: 15000,
          maxBuffer: 16384,
          env: {
            PATH: dirname(process.execPath) + ":/usr/bin:/bin",
            TMPDIR: base,
            CINGCING_TEST_AUTOMATIC_UNKNOWN: "1",
          },
        },
      );
      assert.match(stdout, /pass 1/);
    },
  );
}

test(
  "an actual late automatic receipt ACK permits normal Main drain without a second send",
  { timeout: 16000 },
  async (t) => {
    const held = deferred();
    const f = await setup(t, {
      onOutboundReady(_packet, deliver) {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        deliver();
      },
      onOutboundReply(packet, deliver) {
        if (packet.action === "complete") held.resolve(deliver);
        else deliver();
      },
    });
    assert.equal((await f.start(f.options)).state, "enabled");
    await f.ingress("late-ack-T1", "current before receipt ACK deadline");
    const deliver = await held.promise;
    assert.equal(f.rows()[0].state, "sent");
    t.mock.timers.tick(OUTBOUND_LIMITS.decisionMs + 1);
    t.mock.timers.reset();
    // The original bounded decision gets its turn before the real receipt ACK.
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(f.rawService.control("close"), {
      code: "sender_cleanup_unconfirmed",
    });
    deliver();
    await new Promise((resolve) => setImmediate(resolve));
    await f.handle.close();
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    assert.equal(f.rows()[0].external_message_id, "fixture-receipt-1");
    assert.equal(f.counts.sends, 1);
    assert.equal(f.closePosts.length, 1);
  },
);

test(
  "Main drains a started automatic send before closing a second readiness-only source",
  { timeout: 16000 },
  async (t) => {
    const firstReply = deferred(),
      secondReady = deferred();
    t.after(() =>
      firstReply.resolve({ code: 0, data: { message_id: "fixture-cleanup" } }),
    );
    const f = await setup(t, {
      sdkReply: () => firstReply.promise,
      onOutboundReady(packet, deliver) {
        if (packet.sourceKey === "stop-T2") secondReady.resolve(deliver);
        else deliver();
      },
    });
    assert.equal((await f.start(f.options)).state, "enabled");
    await f.ingress("stop-T1", "first original automatic request");
    await eventually(
      () => f.sdkCalls.length,
      (n) => n === 1,
      "first native SDK call before stop",
    );
    await f.ingress("stop-T2", "second accepted before stop with held notice");
    const deliverSecond = await secondReady.promise;
    assert.deepEqual(
      f.rows().map((row) => row.state),
      ["sending", "pending"],
    );
    const closing = f.handle.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.closePosts.length, 0);
    firstReply.resolve({ code: 0, data: { message_id: "first-after-stop" } });
    await closing;
    assert.deepEqual(await f.physicalClose.promise, { code: 0, signal: null });
    deliverSecond();
    assert.deepEqual(
      f.rows().map((row) => row.state),
      ["sent", "pending"],
    );
    assert.equal(f.rows()[0].external_message_id, "first-after-stop");
    assert.equal(f.counts.sends, 1);
    assert.equal(f.closePosts.length, 1);
  },
);

test("verified original fork opens the actual native thread and validates both inventories before any model submission",
  { timeout: 30000 },
  t => checkIndependentOwnerThread(t, "native-open", { nativeLoginBoundary: true }),
);

test("packaged owner receives both live local native WS turn transcripts", {
  skip: !process.env.CINGCING_TEST_WIRE_LAB && "requires isolated WS lab runner",
  timeout: 35000,
}, t => checkIndependentOwnerThread(t, "wire-lab", {nativeLoginBoundary:true}));

test("independent R9 decision requires the original resolved card and two fresh owner DMs",t=>checkIndependentOwnerThread(t,"prelogin-successor-renew-independent"));
test("independent pilot reports the settled original login deadline once", t =>
  checkIndependentOwnerThread(t, "prelogin-successor-renew-independent-login-deadline"));
for (const outcome of Object.keys(loginStartupOutcomes))
  test(`independent login startup feedback follows the ledger (${outcome})`, t =>
    checkIndependentOwnerThread(t, "prelogin-successor-renew-independent-login-" + outcome));
test("independent R9 late receipt after end cannot unlock another round",t=>checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-late"));
test("independent R9 refuses its original card as a Feishu reply receipt",t=>checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-card-collision"));
test("independent R9 refuses an ID already assigned in the same app by another Context project",t=>checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-db-collision"));

test("one independent login renewal preserves the original cost limit and both old outcomes", t => checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover"));

test("renewed login waits for the isolated native issuer and preserves a final refusal", t => checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover-refused"));

test("renewed login timeout keeps both charges without reopening or resending", t => checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover-withheld"));

test("renewal refuses a new isolated workspace that differs from the private confirmation", t => checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover-wrong-isolated"));

for (const stage of ["login","thread","second"]) test("renewal fences a changed owner selection just before " + stage, t =>
  checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover-changed-before-"+stage));

test("target-only operation prepares at four of nine and retains the selected scope through peer reconnects", t => checkIndependentOwnerThread(t,"prelogin-successor-renew-independent-recover-partial"));
