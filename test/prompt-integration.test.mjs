import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import fsPromises, { readFile, realpath, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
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
} from "../src/main.mjs";
import { startContextProcess } from "../src/context-process.mjs";
import { MANAGED_OUTBOUND_READY_CHANNEL } from "../src/context-protocol.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  OUTBOUND_LIMITS,
} from "../src/managed-outbound-protocol.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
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
let receive;
const sdk = {
  EventDispatcher: class { register(h) { receive = h["im.message.receive_v1"]; return this; } },
  WSClient: class {
    constructor(o) { this.options = o; }
    getConnectionStatus() { return { state: this.state }; }
    start() { this.state = "connected"; this.options.onReady(); }
    close() { this.state = "idle"; }
  },
};
const fixturePort = workerData.fixturePort;
fixturePort.on("message", (event) => receive(event));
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

async function eventually(read, accept, label) {
  const until = performance.now() + 6000;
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
    historyFixture = false,
    sdkReply,
    onOutboundReady,
    onOutboundReply,
    retainedFailureFixture = false,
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
    forkFrames = [],
    sdkCalls = [],
    clients = [],
    closePosts = [],
    challenges = [];
  let inputPort, child, rawService;
  f.config.connectionFactory = (inputs) =>
    createIsolatedFeishuAdapter({
      ...inputs,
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
                const index = f.counts.sends++;
                sdkCalls.push({ receiver: this, input });
                return sdkReply
                  ? sdkReply(index)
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
  const originalFork = childProcess.fork;
  const physicalClose = deferred();
  const live = await f.start({
    async contextFactory(args) {
      const mock = t.mock.method(
        childProcess,
        "fork",
        (entry, argv, options) => {
          child = originalFork(
            entry,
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
          const emit = child.emit;
          child.emit = function (type, ...values) {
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
  }).ready;
  await live.recovery;
  assert.equal(live.store.snapshot().projects[0].connectionStatus, "connected");
  await f.handlers.get("context-service")({
    nodeExecutable: process.execPath,
    projectIds: ["p"],
  });
  const service = live.runtime.contextJournal.service;
  const scope = {
    projectId: "p",
    channelId: "group:" + chatId,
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
    kind: "group",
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
    sourceAudience: { externalChatId: chatId, chatType: "group" },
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
  const original = await claimed.attachAuthority({
    profiles,
    approvedRecords: [approval],
    approvalId: approval.approvalId,
    authorizationVersion: 1,
  });
  async function ingress(id, text, audience = { chatId, chatType: "group" }) {
    const observation = wsFrames.length;
    const eventId = "event-" + id;
    inputPort.postMessage({
      event_id: eventId,
      sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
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
        return wsAcks.has(seq);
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
    child,
    physicalClose,
    authFrames,
    forkFrames,
    sdkCalls,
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
    async restart() {
      wsAcks.clear();
      const restarted = await f.start().ready;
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

test("over-cap canonical ingress records input_limit with zero provider, canonical material or user-facing send", async (t) => {
  const f = await setup(t, { historyFixture: true });
  assert.equal((await f.start(f.options)).state, "enabled");
  await f.ingress("overlong-current", "汉".repeat(45_000));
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
  assert.equal(f.counts.sends, 0);
  assert.equal(f.counts.models, 0);
});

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
