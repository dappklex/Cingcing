import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fsPromises, { readFile, realpath, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, Worker } from "node:worker_threads";
import {
  claimAtomicManagedComposition,
  createIsolatedFeishuAdapter,
  startAtomicManagedFixturePilot,
} from "../src/main.mjs";
import { startContextProcess } from "../src/context-process.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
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
  { withholdAuthAck = false, executableDigest, mode = "worker-normal" } = {},
) {
  const f = await fixture(t);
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
    challenges = [];
  let inputPort, child;
  f.config.connectionFactory = (inputs) =>
    createIsolatedFeishuAdapter({
      ...inputs,
      sdk: {
        AppType: { SelfBuild: 0 },
        Client: class {
          request() {
            return Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
          }
          im = {
            message: {
              create() {
                f.counts.sends++;
                throw Error("REST send outside pre-send fixture");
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
      const mock = t.mock.method(childProcess, "fork", (...argv) => {
        child = originalFork(...argv);
        child.once("close", (code, signal) =>
          physicalClose.resolve({ code, signal }),
        );
        const emit = child.emit;
        child.emit = function (type, ...values) {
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
          return send(frame, ...args);
        };
        return child;
      });
      syncBuiltinESMExports();
      try {
        return await startContextProcess(args);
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
  await service.control("registerChannel", {
    projectId: "p",
    channelId: scope.channelId,
    mainAgentId: "owner",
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
  const sql = new DatabaseSync(
    join(f.domain.actualRoot, "conversations.sqlite"),
    {
      readOnly: true,
      timeout: 100,
    },
  );
  t.after(() => sql.close());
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
    child,
    physicalClose,
    authFrames,
    forkFrames,
    workspace,
    approval,
    challenges,
    ingress,
    rows,
    sql,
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

test("Main's original isolated ingress yields two same-thread canonical outboxes", async (t) => {
  const f = await setup(t);
  assert.equal((await f.start(f.options)).state, "enabled");
  const first = "  first fixture body  ";
  const second = "  second fixture body  ";
  await f.ingress("T1", first);
  await eventually(f.rows, (rows) => rows.length === 1, "first outbox");
  await f.ingress("T1", first);
  assert.equal(f.rows().length, 1);
  await f.ingress("T2", second);
  const rows = await eventually(
    f.rows,
    (value) => value.length === 2,
    "second outbox",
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
  assert.ok(methods.indexOf("account/read") < methods.indexOf("thread/start"));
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
  for (const key of ["dispatch", "message", "turn", "outbox", "logical_key"]) {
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
    assert.equal(row.state, "pending");
    assert.equal(row.attempt_id, null);
    assert.equal(row.external_message_id, null);
    assert.equal(row.receipt_id, null);
  }
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 0);
  assert.equal(
    f.sql
      .prepare(
        "SELECT count(*) AS n FROM managed_deliveries WHERE state='sent'",
      )
      .get().n,
    0,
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
  await assert.rejects(readFile(join(home, "config.toml")), { code: "ENOENT" });
  const stopped = f.sql
    .prepare("SELECT role, exit_receipt FROM managed_processes")
    .all();
  assert.deepEqual(stopped.map((row) => row.role).sort(), [
    "app-server",
    "probe",
  ]);
  assert(stopped.every((row) => row.exit_receipt));
});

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
