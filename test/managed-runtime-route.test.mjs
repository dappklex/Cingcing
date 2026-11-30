// Original registered Runtime callback + genuine A1/A2 + owned fake fork only.
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { Store, createProject } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { Runtime, attachRuntimeOwnership } from "../src/runtime.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import {
  bindManagedAuthorityScopedStop,
  createManagedAuthorityRelay,
  createManagedAuthorityRelayHook,
  retireManagedAuthorityUnconfirmedReservation,
} from "../src/managed-authority-relay.mjs";
import { AUTHORITY_CHANNEL } from "../src/context-protocol.mjs";
import {
  claimContextAuthorityService,
  startContextProcess,
} from "../src/context-process.mjs";
import {
  createPilotFixture,
  deferred,
} from "./helpers/managed-pilot-fixture.mjs";
const routeModule = await import("../src/managed-runtime-route.mjs").catch(
  (e) => {
    if (e.code === "ERR_MODULE_NOT_FOUND") return {};
    throw e;
  },
);
const tick = () => new Promise((r) => setImmediate(r));
async function setup(
  t,
  {
    mount = true,
    realWorker = false,
    group = false,
    writeGate,
    drainFailure,
    retainedScopedFailure,
    lostContext,
    onRetire,
    onForkRequest,
  } = {},
) {
  assert.equal(typeof routeModule.createManagedRuntimeRoute, "function");
  let cleanup, relay, service, tracker, control, sql;
  const pending = new Set(),
    routes = new Set();
  const f = await createPilotFixture(
    {
      after(fn) {
        cleanup = fn;
      },
    },
    { make: false },
  );
  t.after(async () => {
    control?.stop();
    await Promise.allSettled([...pending]);
    // Route receipts use captured Core methods, outside Runtime's job queue.
    // Join them before the Store drain and before removing the fixture tree.
    for (const route of routes) {
      if (drainFailure)
        await assert.rejects(route.drain(), { code: drainFailure });
      else await route.drain();
    }
    if (control) await control.drain();
    sql?.close();
    if (lostContext) await assert.rejects(relay.close());
    else if (retainedScopedFailure) {
      await assert.rejects(relay.close());
      await assert.rejects(f.owner.close(), { code: "owner_cleanup_unconfirmed" });
    } else if (relay) await relay.close();
    else await service?.close();
    await store.drain();
    tracker?.close();
    if (!retainedScopedFailure && !lostContext) await cleanup();
  });
  const store = new Store(join(f.base, "route.json"), {
    beforeCommit: createManagedAuthorityRelayHook(),
    ...(writeGate ? { writeGate } : {}),
  });
  await store.load();
  await store.transact((s) =>
    s.projects.push({
      ...f.store.snapshot().projects[0],
      introductionEstablished: true,
    }),
  );
  tracker = createAuthorityTracker(store);
  const record = group
    ? {
        ...f.record,
        scope: { ...f.record.scope, channelId: "group:group" },
        sourceAudience: { externalChatId: "group", chatType: "group" },
      }
    : f.record;
  const approvals = f.make({
    store,
    tracker,
    approvedRecords: [record],
    retire(p, reason) {
      onRetire?.(reason);
      return relay?.retireApproval({ approvalId: p.approvalId, reason });
    },
  });
  const fork = childProcess.fork;
  let child;
  if (!realWorker)
    t.mock.method(childProcess, "fork", (path, args, options) => {
      assert.equal(
        path,
        fileURLToPath(new URL("../src/context-worker.mjs", import.meta.url)),
      );
      child = fork(
        fileURLToPath(
          new URL("./fixtures/managed-authority-child.mjs", import.meta.url),
        ),
        args,
        options,
      );
      if (onForkRequest) {
        const send = child.send;
        child.send = function (frame, ...rest) {
          onForkRequest(frame);
          return Reflect.apply(send, this, [frame, ...rest]);
        };
      }
      return child;
    });
  syncBuiltinESMExports();
  try {
    service = await startContextProcess({
      databasePath: join(f.base, "synthetic.sqlite"),
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  if (group)
    await service.control("registerChannel", {
      projectId: "p",
      channelId: "group:group",
      kind: "group",
      mainAgentId: "owner",
    });
  relay = createManagedAuthorityRelay({
    store,
    tracker,
    owner: f.owner,
    domain: f.domain,
    approvals,
    service,
  });
  const proof = approvals.capture({ approvalId: "approval" }),
    attachment = await relay.attach({
      approvalProof: proof,
      authorizationVersion: 1,
    });
  const descriptors = [],
    legacy = [];
  const connectionFactory = async (d) => {
    descriptors.push(d);
    return {
      async connect() {},
      async close() {},
      async sendText() {
        throw Error("no outbound");
      },
    };
  };
  const runtime = new Runtime({
    store,
    secrets: {
      async get() {
        throw Error("no secrets");
      },
    },
    orca: {
      async send(p, text) {
        legacy.push(text);
        return { status: "input_accepted" };
      },
    },
    connectionFactory,
  });
  function run(fn) {
    const p = Promise.resolve().then(fn);
    pending.add(p);
    void p.then(
      () => pending.delete(p),
      () => pending.delete(p),
    );
    return p;
  }
  control = attachRuntimeOwnership(runtime, {
    connectionFactory,
    assertAdmission() {
      f.owner.assertActive();
    },
    run,
    receipt: (fn) => fn(),
    retainConnectionSource() {
      throw Error("unknown source");
    },
    async close() {
      control.stop();
      await control.drain();
    },
  });
  await runtime.connectNow("p");
  sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  async function command(op) {
    const fixtureId = "command-" + Math.random();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.off("message", listen);
        reject(Error("fixture deadline"));
      }, 2000);
      function listen(m) {
        if (m.fixtureId === fixtureId) {
          clearTimeout(timer);
          child.off("message", listen);
          resolve(m.data);
        }
      }
      child.on("message", listen);
      child.send({ fixtureId, op });
    });
  }
  const makeRoute = () => {
    const route = routeModule.createManagedRuntimeRoute({
      runtime,
      relay,
      attachment,
      service,
    });
    routes.add(route);
    return route;
  };
  const route = mount ? makeRoute() : undefined;
  const event = (
    id = "one",
    text = " exact current text ",
    patch = {},
    { createTime } = {},
  ) => ({
    ...parseFeishuInbound(
      {
        event_id: "event-" + id,
        sender: { sender_type: "user", sender_id: { open_id: "human" } },
        message: {
          message_id: id,
          chat_id: record.sourceAudience.externalChatId,
          chat_type: record.sourceAudience.chatType,
          ...(group ? { mentions: [{ id: { open_id: "bot" } }] } : {}),
          message_type: "text",
          content: JSON.stringify({ text }),
          // Feishu's message.create_time, as a real receive_v2 event carries it.
          ...(createTime === undefined ? {} : { create_time: createTime }),
        },
      },
      "bot",
    ),
    ...patch,
  });
  return {
    ...f,
    record,
    store,
    tracker,
    relay,
    attachment,
    approvals,
    service,
    child,
    runtime,
    sql,
    route,
    makeRoute,
    descriptors,
    legacy,
    event,
    command,
    input: (e) => descriptors.at(-1).onMessage(e, { check() {} }),
    async wait(predicate) {
      const until = performance.now() + 2500;
      for (;;) {
        const state = await command("snapshot");
        if (predicate(state)) return state;
        assert(performance.now() < until, "fixture phase deadline");
        await tick();
      }
    },
    rows() {
      return store.snapshot().managedRuntimeRoutes.activations[0];
    },
  };
}

test("genuine registered two turns use one managed thread, exact text and no legacy lane", async (t) => {
  const f = await setup(t);
  assert.equal((await f.route.activate()).state, "enabled");
  const first = "  first current only  ";
  assert.deepEqual(await f.input(f.event("one", first)), {
    status: "received",
  });
  await f.wait((s) => s.submits === 1);
  await f.command("complete");
  assert.deepEqual(await f.input(f.event("two", "second")), {
    status: "received",
  });
  await f.wait((s) => s.submits === 2);
  await f.command("complete");
  const s = await f.command("snapshot");
  assert.deepEqual(
    s.inputs.map((i) => i.bodyHash),
    [first, "second"].map((x) => createHash("sha256").update(x).digest("hex")),
  );
  assert(
    s.inputs.every(
      (i) =>
        i.itemCount === 1 &&
        i.type === "text" &&
        i.keys.join(",") === "current,references" &&
        i.currentKeys.join(",") === "body,messageId,seq" &&
        i.referenceCount === 0,
    ),
  );
  assert.equal(s.opens, 1);
  assert.equal(
    f.sql
      .prepare(
        "SELECT count(*) n FROM owned_sessions WHERE contract_receipt IS NOT NULL",
      )
      .get().n,
    1,
  );
  assert.equal(f.legacy.length, 0);
  assert.equal(f.store.snapshot().deliveries.length, 0);
  assert.deepEqual(
    f.sql
      .prepare("SELECT body FROM messages ORDER BY rowid")
      .all()
      .map((x) => x.body),
    [first, "second"],
  );
  assert.deepEqual(
    f.rows().sources.map((s) => s.state),
    ["admitted", "admitted"],
  );
});
test("a registered owner message carrying Feishu's 13-digit create_time is admitted by the managed entry and reaches the managed thread", async (t) => {
  const f = await setup(t);
  assert.equal((await f.route.activate()).state, "enabled");
  const createTime = String(Date.now()),
    body = " timed current only ";
  const timed = f.event("timed", body, {}, { createTime });
  assert.equal(timed.createdAt, Number(createTime));
  assert.deepEqual(await f.input(timed), { status: "received" });
  // A carried creation time that is not a positive epoch-millisecond integer
  // is refused by the entry, before any lane.
  assert.deepEqual(
    await f.input({ ...timed, createdAt: Number(createTime) + 0.5 }),
    { status: "ignored" },
  );
  await f.wait((s) => s.submits === 1);
  await f.command("complete");
  const s = await f.command("snapshot");
  assert.deepEqual(
    s.inputs.map((i) => i.bodyHash),
    [createHash("sha256").update(body).digest("hex")],
  );
  // The admitted source is recorded under the digest of the whole event, the
  // authenticated creation time included.
  assert.deepEqual(
    f.rows().sources.map((x) => [x.sourceKey, x.state, x.inputDigest]),
    [["timed", "admitted", routeModule.managedRuntimeSourceDigest(timed)]],
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal(f.legacy.length, 0);
  assert.equal(f.store.snapshot().deliveries.length, 0);
});
test("plain incoming DTO cannot mint registered source permission or enter legacy after activation", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  assert.deepEqual(await f.runtime.incoming("p", f.event()), {
    status: "ignored",
  });
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  assert.equal(f.legacy.length, 0);
});
test("duplicate current message reuses exact dispatch and conflicting body never executes either lane", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const e = f.event();
  await f.input(e);
  await f.wait((s) => s.submits === 1);
  assert.deepEqual(await f.input(e), { status: "duplicate" });
  await assert.rejects(f.input(f.event("one", "conflict")));
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal(f.legacy.length, 0);
});
for (const count of [100, 1000])
  test(`${count} unrelated old records never inflate the current managed prompt`, async (t) => {
    const f = await setup(t);
    await f.store.transact((s) => {
      for (let i = 0; i < count; i++)
        s.messages.push({
          id: "old" + i,
          projectId: "unrelated",
          direction: "inbound",
          source: { chatId: "old", chatType: "p2p" },
          text: "OLD NEVER INPUT",
          status: "received",
        });
    });
    const canonical = new ConversationStore(join(f.base, "synthetic.sqlite"));
    canonical.registerAgent({ projectId: "old", agentId: "owner" });
    canonical.registerChannel({
      projectId: "old",
      channelId: "old",
      kind: "private",
      mainAgentId: "owner",
    });
    for (let i = 0; i < count; i++)
      canonical.append(
        { projectId: "old", channelId: "old", agentId: "owner" },
        {
          sourceKey: "old-" + i,
          targetAgentId: "owner",
          actorId: "human",
          body: "OLD NEVER INPUT",
        },
      );
    canonical.close();
    await f.route.activate();
    await f.input(f.event());
    await f.wait((s) => s.submits === 1);
    assert.deepEqual(
      (await f.command("snapshot")).inputs.map((i) => i.bodyHash),
      [createHash("sha256").update(" exact current text ").digest("hex")],
    );
    assert.equal(
      f.sql
        .prepare(
          "SELECT count(*) n FROM tasks t JOIN messages m ON m.id=t.message WHERE m.project='old'",
        )
        .get().n,
      count,
    );
    assert.deepEqual(
      f.sql
        .prepare("SELECT body FROM messages WHERE project='p'")
        .all()
        .map((x) => x.body),
      [" exact current text "],
    );
    assert.equal(f.legacy.length, 0);
  });
for (const status of [
  "queued",
  "sending",
  "sent",
  "uncertain",
  "blocked",
  "cancelled",
  "turn_started",
])
  test(`old Core ${status} source refuses activation even with empty SQLite`, async (t) => {
    const f = await setup(t);
    await f.store.transact((s) =>
      s.deliveries.push({
        id: "old",
        projectId: "p",
        source: f.event("old"),
        status,
        kind: "message",
        text: "old",
      }),
    );
    assert.equal((await f.route.activate()).state, "blocked");
    assert.equal(f.rows().code, "activation_nonfresh");
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
      0,
    );
    await f.input(f.event());
    assert.equal(f.legacy.length, 0);
  });
test("journal append held before canonical write prevents activation and late receipt cannot revive it", async (t) => {
  const f = await setup(t),
    entered = deferred(),
    release = deferred();
  f.runtime.contextJournal = {
    supports() {
      return true;
    },
    async record(p, d, { check } = {}) {
      entered.resolve();
      await release.promise;
      check?.();
      return { messageId: "original", taskId: "original" };
    },
  };
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "old",
      projectId: "p",
      source: f.event("old"),
      status: "queued",
      kind: "message",
      text: "old",
      target: { id: "owner" },
    }),
  );
  const flushing = f.runtime.flush();
  void flushing.catch(() => {});
  await entered.promise;
  const result = await f.route.activate();
  assert.notEqual(result.state, "enabled");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  release.resolve();
  await flushing.catch(() => {});
  assert.equal(f.legacy.length, 0);
  assert.notEqual(f.rows().state, "enabled");
});
test("persisted activation survives route absence and cannot be adopted by a second instance", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const closing = f.route.close();
  assert.deepEqual(await f.input(f.event()), { status: "ignored" });
  assert.throws(() =>
    routeModule.createManagedRuntimeRoute({
      runtime: f.runtime,
      relay: f.relay,
      attachment: {},
      service: f.service,
    }),
  );
  assert.equal(f.legacy.length, 0);
  await closing;
});
test("commands, recovered/media/reply and third intent stay managed blocked with no legacy effects", async (t) => {
  for (const patch of [
    { text: "/clear" },
    { source: "feishu-recovered" },
    { messageType: "image", parts: [{ type: "image", imageKey: "synthetic" }] },
    { parentId: "unqualified-reply" },
  ]) {
    const f = await setup(t);
    await f.route.activate();
    await f.input(f.event("blocked", "text", patch));
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
      0,
    );
    assert.equal(f.legacy.length, 0);
  }
});
test("actor, current app/target/group ABA and connection replacement refuse original authority", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.input(f.event("foreign", "x", { actorId: "foreign" }));
  assert.equal(f.rows().sources.length, 0);
  await f.store.transact((s) => {
    s.projects[0].appId = "other";
  });
  await f.store.transact((s) => {
    s.projects[0].appId = "app";
  });
  assert.deepEqual(await f.input(f.event()), { status: "ignored" });
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  assert.equal(f.legacy.length, 0);
});

test("earlier legacy admission held before Core commit blocks activation while both stores are empty", async (t) => {
  const f = await setup(t, { mount: false }),
    entered = deferred(),
    release = deferred();
  const original = f.runtime.sessionInput;
  f.runtime.sessionInput = async () => {
    entered.resolve();
    await release.promise;
    return false;
  };
  const input = f.input(f.event("legacy"));
  void input.catch(() => {});
  await entered.promise;
  assert.equal(f.store.snapshot().messages.length, 0);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
  const route = f.makeRoute(),
    result = await route.activate();
  assert.notEqual(result.state, "enabled");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  release.resolve();
  await input.catch(() => {});
  f.runtime.sessionInput = original;
  assert.equal(f.legacy.length, 0);
  assert.equal(f.store.snapshot().messages.length, 0);
});
test("successful activation window is not incorrectly reused as a later message deadline", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const now = performance.now.bind(performance),
    offset = 6000;
  t.mock.method(performance, "now", () => now() + offset);
  assert.deepEqual(await f.input(f.event()), { status: "received" });
  await f.wait((s) => s.submits === 1);
});
test("duplicate after A2 retirement is not a new authorized handler success", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const e = f.event();
  await f.input(e);
  await f.wait((s) => s.submits === 1);
  await f.relay.retire({ attachment: f.attachment, reason: "operator_stop" });
  assert.deepEqual(await f.input(e), { status: "ignored" });
  assert.equal(f.legacy.length, 0);
});
test("second constructor on the exact owned Runtime cannot replace the original consumer", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  assert.throws(() => f.makeRoute(), { code: "managed_route_blocked" });
  assert.equal(f.rows().state, "enabled");
});
test("durable Core fence denies direct new legacy publication and preserves original late receipt", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await assert.rejects(
    f.store.transact((s) =>
      s.messages.push({
        id: "intruder",
        projectId: "p",
        direction: "inbound",
        source: f.event(),
        text: "x",
      }),
    ),
    { code: "MANAGED_LEGACY_FENCED" },
  );
  await assert.rejects(
    f.store.transact((s) => s.events.push({ id: "unknown", projectId: "p" })),
    { code: "MANAGED_LEGACY_FENCED" },
  );
  await assert.rejects(
    f.store.transact((s) => s.events.push({ id: "global-unattributed" })),
    { code: "MANAGED_LEGACY_FENCED" },
  );
  assert.equal(f.store.snapshot().messages.length, 0);
  assert.equal(f.legacy.length, 0);
});
test("commands do not run sessionInput and media never enters its legacy normalizer", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  let calls = 0;
  f.runtime.sessionInput = async () => {
    calls++;
    throw Error("legacy command");
  };
  f.runtime.incomingMedia = async () => {
    calls++;
    throw Error("legacy media");
  };
  await f.input(f.event("command", "/clear"));
  const image = parseFeishuInbound(
    {
      event_id: "image-event",
      sender: { sender_type: "user", sender_id: { open_id: "human" } },
      message: {
        message_id: "image",
        chat_id: "chat",
        chat_type: "p2p",
        message_type: "image",
        content: JSON.stringify({ image_key: "fixture" }),
      },
    },
    "bot",
  );
  await f.input(image);
  assert.equal(calls, 0);
  assert.deepEqual(
    f.rows().sources.map((s) => [s.route, s.state, s.code]),
    [
      ["managed", "blocked", "unsupported_input"],
      ["managed", "blocked", "unsupported_input"],
    ],
  );
});
test("upstream canonical character bound stays unchanged and managed byte bound refuses multibyte excess", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const body = "  " + "x".repeat(49996) + "  ";
  assert.deepEqual(await f.input(f.event("large", body)), {
    status: "received",
  });
  await f.wait((s) => s.submits === 1);
  assert.equal(f.sql.prepare("SELECT body FROM messages").get().body, body);
  await f.input(f.event("over", "汉".repeat(50000)));
  assert.equal(f.rows().sources[1].code, "input_limit");
  assert.equal(f.legacy.length, 0);
});
test(
  "activation decision has one bounded deadline even when Core intent publication is still owned",
  { timeout: 8000 },
  async (t) => {
    const f = await setup(t),
      entered = deferred(),
      release = deferred(),
      rename = fsPromises.rename;
    let held = false;
    t.mock.method(fsPromises, "rename", async (src, dst) => {
      const next =
        dst === f.store.file ? JSON.parse(await readFile(src, "utf8")) : null;
      if (
        !held &&
        next?.managedRuntimeRoutes?.activations[0]?.state === "activating"
      ) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return rename(src, dst);
    });
    syncBuiltinESMExports();
    const activation = f.route.activate();
    await entered.promise;
    let timer;
    try {
      const result = await Promise.race([
        activation,
        new Promise((resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Error("activation decision exceeded bounded test deadline"),
              ),
            6200,
          );
        }),
      ]);
      assert.equal(result.state, "activation_unknown");
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
        0,
      );
    } finally {
      clearTimeout(timer);
      release.resolve();
      await activation;
      await f.store.drain();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.notEqual(f.rows().state, "enabled");
    assert.equal(f.legacy.length, 0);
  },
);
test("actual default worker with genuine local attachment refuses missing qualified policy/auth", async (t) => {
  const f = await setup(t, { realWorker: true });
  await f.service.control("registerAgent", {
    projectId: "p",
    agentId: "owner",
  });
  await f.service.control("registerChannel", {
    projectId: "p",
    channelId: "private:chat",
    kind: "private",
    mainAgentId: "owner",
  });
  assert.equal((await f.route.activate()).state, "blocked");
  assert.equal(f.rows().code, "waiting_credentials");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.deepEqual(await f.input(f.event()), { status: "ignored" });
  assert.equal(f.legacy.length, 0);
});
test("actual lost dispatch RPC receipt is queried once by original source and never resent/fallback", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.command("holdDispatchRoute");
  const input = f.input(f.event("lost"));
  await f.wait((s) => s.submits === 1);
  await f.command("loseDispatchReply");
  assert.deepEqual(await input, { status: "ignored" });
  await f.route.drain();
  assert.equal(f.rows().sources[0].state, "admitted");
  assert.deepEqual(await f.input(f.event("lost")), { status: "duplicate" });
  assert.equal((await f.command("snapshot")).submits, 1);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal(f.legacy.length, 0);
});
test("JSON managed source intent receipt loss never dispatches SQLite and retains disk fact without diagnostics", async (t) => {
  const f = await setup(t, { drainFailure: "activation_unconfirmed" });
  await f.route.activate();
  const rename = fsPromises.rename;
  let lost = false;
  t.mock.method(fsPromises, "rename", async (src, dst) => {
    const next =
      dst === f.store.file ? JSON.parse(await readFile(src, "utf8")) : null;
    await rename(src, dst);
    if (!lost && next?.managedRuntimeRoutes?.activations[0]?.sources.length) {
      lost = true;
      throw Error("synthetic lost rename receipt");
    }
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.input(f.event()));
    const persisted = JSON.parse(await readFile(f.store.file, "utf8"));
    assert.equal(
      persisted.managedRuntimeRoutes.activations[0].sources[0].state,
      "pending",
    );
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
      0,
    );
    assert.equal(f.legacy.length, 0);
    assert.throws(() => f.input(f.event()), { code: "managed_route_blocked" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
test("legacy journal append already admitted across fence keeps exact late receipt but cannot send Agent", async (t) => {
  const f = await setup(t),
    entered = deferred(),
    release = deferred();
  const receipt = { messageId: "known-old", taskId: "known-task" };
  f.runtime.contextJournal = {
    supports() {
      return true;
    },
    async record() {
      entered.resolve();
      await release.promise;
      return receipt;
    },
  };
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "old",
      projectId: "p",
      source: f.event("old"),
      status: "queued",
      kind: "message",
      text: "old",
      target: { id: "owner" },
    }),
  );
  const flushing = f.runtime.flush();
  await entered.promise;
  const result = await f.route.activate();
  assert.equal(result.state, "blocked");
  release.resolve();
  await flushing;
  assert.deepEqual(f.store.snapshot().deliveries[0].contextRecord, receipt);
  assert.equal(f.legacy.length, 0);
});
test("third source closes finite audience admission without deleting history or creating new grants", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.input(f.event("one"));
  await f.wait((s) => s.submits === 1);
  await f.command("complete");
  await f.input(f.event("two"));
  await f.wait((s) => s.submits === 2);
  await f.command("complete");
  assert.deepEqual(await f.input(f.event("third")), { status: "ignored" });
  assert.equal(f.rows().code, "capacity_exhausted");
  assert.equal(f.rows().sources.length, 2);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    2,
  );
  assert.equal(f.legacy.length, 0);
});
for (const field of ["ownerId", "terminalHandle", "allowedChatIds"])
  test(`committed ${field} ABA cannot revive original managed authority`, async (t) => {
    const f = await setup(t);
    await f.route.activate();
    const before = f.store.snapshot().projects[0][field];
    await f.store.transact((s) => {
      s.projects[0][field] = field === "allowedChatIds" ? [] : "different";
    });
    await f.store.transact((s) => {
      s.projects[0][field] = before;
    });
    await assert.rejects(f.input(f.event()), {
      code: "runtime_callback_unavailable",
    });
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
      0,
    );
    assert.equal(f.legacy.length, 0);
  });
test("current callback after replacement is distinct and old callback cannot submit to either lane", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const old = f.descriptors[0];
  await f.runtime.connectNow("p");
  assert.deepEqual(await old.onMessage(f.event(), { check() {} }), {
    status: "ignored",
  });
  assert.deepEqual(await f.input(f.event("new")), { status: "ignored" });
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  assert.equal(f.legacy.length, 0);
});

for (const edit of ["duplicate_id", "retarget_existing"])
  test(`Core publication fence refuses ${edit} source identity laundering`, async (t) => {
    const f = await setup(t);
    await f.store.transact((s) =>
      s.messages.push({
        id: "old-other",
        projectId: "p",
        direction: "inbound",
        kind: "message",
        source: { ...f.event("other"), chatId: "other" },
        text: "old",
      }),
    );
    await f.route.activate();
    await assert.rejects(
      f.store.transact((s) => {
        if (edit === "duplicate_id")
          s.messages.push({ ...s.messages[0], source: f.event("managed") });
        else s.messages[0].source = f.event("managed");
      }),
      { code: "MANAGED_LEGACY_FENCED" },
    );
  });
for (const kind of [
  "event",
  "missing_source",
  "missing_project",
  "history",
  "decision",
])
  test(`Core ${kind} historical attribution never counts as a fresh audience`, async (t) => {
    const f = await setup(t);
    await f.store.transact((s) => {
      if (kind === "event") s.events.push({ id: "unattributable" });
      if (kind === "missing_source")
        s.messages.push({ id: "old", projectId: "p", text: "old" });
      if (kind === "missing_project")
        s.messages.push({ id: "old", text: "old" });
      if (kind === "history") s.history = [{ text: "old" }];
      if (kind === "decision")
        s.decisions.push({ id: "old", projectId: "p", status: "resolved" });
    });
    assert.notEqual((await f.route.activate()).state, "enabled");
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
      0,
    );
  });
test("existing actual canonical task stays journaled and is never adopted or executed", async (t) => {
  const f = await setup(t),
    canonical = new ConversationStore(join(f.base, "synthetic.sqlite"));
  canonical.append(f.record.scope, {
    sourceKey: "old",
    targetAgentId: "owner",
    actorId: "human",
    body: "old",
  });
  canonical.close();
  assert.equal((await f.route.activate()).state, "blocked");
  assert.equal(f.rows().code, "activation_nonfresh");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM tasks WHERE status='queued'").get().n,
    1,
  );
  assert.equal((await f.command("snapshot")).submits, 0);
});
test("rejected journal source remains unconfirmed after Core rows disappear and never becomes freshness", async (t) => {
  const f = await setup(t);
  f.runtime.contextJournal = {
    supports() {
      return true;
    },
    async record() {
      throw Error("synthetic unknown journal result");
    },
  };
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "old",
      projectId: "p",
      source: f.event("old"),
      status: "queued",
      kind: "message",
      text: "old",
      contextNoticeSent: true,
    }),
  );
  await f.runtime.flush();
  await f.store.transact((s) => {
    s.deliveries = [];
  });
  assert.notEqual((await f.route.activate()).state, "enabled");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.equal(f.legacy.length, 0);
});
test("async current checks cannot mint source permission and rejected native check is observed", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const unhandled = [];
  const listen = (e) => unhandled.push(e);
  process.on("unhandledRejection", listen);
  t.after(() => process.off("unhandledRejection", listen));
  const result = Promise.reject(Error("synthetic check failure")); // consumed by the actual registered check boundary
  assert.throws(
    () => f.descriptors.at(-1).onMessage(f.event(), { check: () => result }),
    { code: "managed_route_blocked" },
  );
  await tick();
  assert.equal(unhandled.length, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
});

test("private managed audience does not hijack an unrelated authorized legacy group", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.input(
    f.event("other", "legacy other audience", {
      chatId: "group",
      chatType: "group",
      mentionedBot: true,
    }),
  );
  assert.equal(f.legacy.length, 1);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  await f.input(f.event("managed"));
  await f.wait((s) => s.submits === 1);
  assert.equal(f.legacy.length, 1);
});
test("actual group audience requires bot mention, rejects foreign actor and preserves fixed group target", async (t) => {
  const f = await setup(t, { group: true });
  assert.equal((await f.route.activate()).state, "enabled");
  assert.deepEqual(
    await f.input(f.event("not-mentioned", "x", { mentionedBot: false })),
    { status: "ignored" },
  );
  assert.deepEqual(
    await f.input(f.event("foreign", "x", { actorId: "foreign" })),
    { status: "ignored" },
  );
  await f.input(f.event("group-input"));
  await f.wait((s) => s.submits === 1);
  const target = JSON.parse(
    f.sql.prepare("SELECT target_json FROM managed_send_targets").get()
      .target_json,
  );
  assert.equal(target.externalChatId, "group");
  assert.equal(target.chatType, "group");
  assert.equal(f.legacy.length, 0);
});
for (const phase of ["intent", "enabled"])
  test(`Core ${phase} publication response failure retains deny fence without provider submit`, async (t) => {
    const f = await setup(t, { drainFailure: "activation_unconfirmed" }),
      rename = fsPromises.rename;
    let lost = false;
    t.mock.method(fsPromises, "rename", async (src, dst) => {
      const next =
        dst === f.store.file ? JSON.parse(await readFile(src, "utf8")) : null;
      await rename(src, dst);
      if (
        !lost &&
        next?.managedRuntimeRoutes?.activations[0]?.state ===
          (phase === "intent" ? "activating" : "enabled")
      ) {
        lost = true;
        throw Error("synthetic lost rename receipt");
      }
    });
    syncBuiltinESMExports();
    try {
      assert.equal((await f.route.activate()).state, "activation_unknown");
      assert.throws(() => f.input(f.event()), {
        code: "managed_route_blocked",
      });
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
        0,
      );
      assert.equal(f.legacy.length, 0);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
test("qualified close joins original child ACK and scoped publication without retiring the owner callback", async (t) => {
  let nested;
  const f = await setup(t, {
    onRetire(reason) {
      if (reason === "closed") {
        nested = f.route.close();
        assert.throws(() => f.relay.assertCurrent(f.attachment), {
          code: "AUTHORITY_CHANGED",
        });
      }
    },
  });
  assert.equal((await f.route.activate()).state, "enabled");
  const activationId = f.rows().activationId;
  const ownerProof = f.tracker.capture("p");
  const connection = f.runtime.connections.get("p");
  const callback = f.descriptors.at(-1);
  const publishing = deferred(), release = deferred();
  const rename = fsPromises.rename;
  t.mock.method(fsPromises, "rename", async (src, dst) => {
    if (dst === f.store.file) {
      const next = JSON.parse(await readFile(src, "utf8"));
      if (next.managedRuntimeRoutes?.activations[0].code === "closed") {
        assert.equal(f.route.close(), closing);
        publishing.resolve();
        await release.promise;
      }
    }
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  await f.command("holdAck");
  let settled = false;
  const closing = f.route.close();
  const completion = closing.then(() => { settled = true; });
  try {
    assert.equal(nested, closing);
    assert.equal(f.route.close(), closing);
    assert.deepEqual(await f.input(f.event()), { status: "ignored" });
    await f.wait((s) => s.retired === 1);
    assert.equal(settled, false);
    assert.equal(f.rows().state, "enabled");
    assert.equal(f.tracker.assertCurrent(ownerProof).id, "p");
    await f.command("releaseAck");
    const stage = await Promise.race([
      publishing.promise.then(() => "publishing"),
      completion.then(() => "finished"),
    ]);
    assert.equal(stage, "publishing");
    assert.equal(settled, false);
    assert.equal(f.rows().state, "enabled");
  } finally {
    await f.command("releaseAck");
    release.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await completion;
  }
  assert.equal(f.rows().activationId, activationId);
  assert.equal(f.rows().state, "blocked");
  assert.equal(f.rows().code, "closed");
  assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
  assert.equal(f.tracker.assertCurrent(ownerProof).id, "p");
  assert.equal(f.runtime.connections.get("p"), connection);
  assert.equal(f.descriptors.at(-1), callback);
  await callback.onMessage(
    f.event("owner-group", "owner remains connected", {
      chatId: "group", chatType: "group", mentionedBot: true,
    }),
    { check() {} },
  );
  assert.equal(f.legacy.length, 1);
  assert.equal((await f.command("snapshot")).closeRequested, false);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  const restarted = new Store(f.store.file);
  await restarted.load();
  const runtime = new Runtime({ store: restarted });
  runtime.sessionInput = async () => assert.fail("scoped stop fell back after restart");
  assert.deepEqual(await runtime.incoming("p", f.event("restart", "/clear")), {
    status: "ignored",
  });
});
async function checkLateRouteClose(t, boundary) {
  let closingWrites = 0, observeWrites = false;
  const f = await setup(t, {
    lostContext: boundary === "unexpected exit",
    drainFailure: "activation_unconfirmed",
    writeGate: {
      runWrite(fn) {
        if (observeWrites) closingWrites++;
        return fn();
      },
    },
  });
  if (boundary === "unacknowledged reservation") {
    const rename = fsPromises.rename;
    const fault = t.mock.method(fsPromises, "rename", async (src, dst) => {
      await rename(src, dst);
      if (dst === f.store.file) throw Error("lost reservation publication ACK");
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.route.reserve(), { outcome: "outcome_unknown" });
    } finally {
      fault.mock.restore();
      syncBuiltinESMExports();
    }
  } else await f.route.reserve();
  const port = claimContextAuthorityService(f.service);
  let shuttingDown;
  if (boundary === "unexpected exit") {
    const exited = once(f.child, "exit", { signal: AbortSignal.timeout(8000) });
    assert.equal(f.child.kill("SIGTERM"), true);
    assert.deepEqual(await exited, [null, "SIGTERM"]);
    assert.equal(port.isCurrent(), false);
  } else if (boundary === "relay shutdown before child ACK") {
    await f.command("holdAck");
    shuttingDown = f.relay.close();
  } else {
    if (boundary === "physical completion") {
      await f.relay.retireApproval({
        approvalId: f.record.approvalId, reason: "closed",
      });
      await f.service.close();
    } else await f.relay.close();
    await port.physical;
  }
  try {
    if (shuttingDown) {
      await f.wait((state) => state.retired === 1);
      assert.equal(port.isCurrent(), true);
    }
    const disk = await readFile(f.store.file, "utf8");
    observeWrites = true;
    const closing = f.route.close();
    assert.equal(f.route.close(), closing);
    await assert.rejects(closing, { code: "activation_unconfirmed" });
    await f.store.drain();
    assert.equal(closingWrites, 0);
    assert.equal(await readFile(f.store.file, "utf8"), disk);
  } finally {
    if (shuttingDown) {
      await f.command("releaseAck");
      await shuttingDown;
    }
  }
}

for (const boundary of [
  "relay close", "unacknowledged reservation", "physical completion",
  "relay shutdown before child ACK",
]) {
  test(`route retirement refuses first close after ${boundary}`, { timeout: 24000 },
    (t) => checkLateRouteClose(t, boundary));
}

test("route retirement already admitted holds Owner past physical completion", { timeout: 24000 }, async (t) => {
  const entered = deferred(), release = deferred();
  let hold = false;
  const f = await setup(t, {
    writeGate: {
      runWrite(fn) {
        if (!hold) return fn();
        entered.resolve();
        return release.promise.then(fn);
      },
    },
  });
  await f.route.reserve();
  hold = true;
  const closing = f.route.close();
  let ownerClose;
  try {
    await entered.promise;
    const relayClose = f.relay.close();
    await f.service.close();
    await claimContextAuthorityService(f.service).physical;
    let released = false;
    ownerClose = f.owner.close().then(() => { released = true; });
    const state = await Promise.race([
      ownerClose.then(() => "released"),
      new Promise((resolve) => setTimeout(() => resolve("held"), 100)),
    ]);
    assert.equal(state, "held");
    assert.equal(released, false);
    assert.equal(f.route.close(), closing);
    release.resolve();
    await closing;
    await relayClose;
    await ownerClose;
    assert.equal(f.rows().code, "closed");
  } finally {
    release.resolve();
    await ownerClose;
  }
});

test("qualified close keeps the held original dispatch receipt after terminal publication", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.command("holdDispatchRoute");
  const input = f.input(f.event("held-scoped"));
  await f.wait((s) => s.submits === 1);
  try {
    await f.route.close();
    assert.equal(f.rows().code, "closed");
    assert.equal(f.rows().sources[0].state, "pending");
    assert.deepEqual(await f.input(f.event("fresh-scoped")), { status: "ignored" });
    await f.command("releaseRoute");
    assert.deepEqual(await input, { status: "ignored" });
    await f.route.drain();
    const source = f.rows().sources[0];
    assert.equal(source.state, "admitted");
    assert.equal(source.sourceKey, "held-scoped");
    assert.equal(
      f.sql.prepare("SELECT id FROM managed_dispatches").get().id,
      source.dispatchId,
    );
    assert.equal((await f.command("snapshot")).submits, 1);
    assert.equal(f.rows().sources.length, 1);
  } finally {
    await f.command("releaseRoute");
  }
});

async function exerciseUnconfirmedReservation(t, fault) {
  const entered = deferred(), release = deferred();
  const forkActions = [];
  let closing, reentered, originalRow;
  const f = await setup(t, {
    drainFailure: "activation_unconfirmed",
    retainedScopedFailure: true,
    onRetire(reason) {
      if (reason === "closed") reentered = f.route.close();
    },
    onForkRequest(frame) {
      if (frame.channel) forkActions.push([frame.channel, frame.action]);
    },
  });
  await f.command("holdClose");
  const rename = fsPromises.rename;
  const mock = t.mock.method(fsPromises, "rename", async (src, dst) => {
    if (dst === f.store.file) {
      const next = JSON.parse(await readFile(src, "utf8"));
      if (next.managedAuthorityFence) {
        assert.equal(f.route.close(), closing);
        if (fault === "reserve-emergency-write")
          throw Error("controlled failed emergency publication");
      }
      const row = next.managedRuntimeRoutes?.activations[0];
      if (!originalRow && row?.state === "activating") {
        originalRow = row;
        entered.resolve();
        if (fault === "reserve-late") await release.promise;
        else {
          await rename(src, dst);
          throw Error("controlled lost original reservation ACK");
        }
      }
    }
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  try {
    const original = f.route.reserve();
    await entered.promise;
    await assert.rejects(original, { outcome: "outcome_unknown" });
    assert.equal(f.store.snapshot().managedRuntimeRoutes, undefined);
    if (fault !== "reserve-late") {
      const disk = JSON.parse(await readFile(f.store.file, "utf8"));
      assert.deepEqual(disk.managedRuntimeRoutes.activations, [originalRow]);
    }
    for (const retire of [
      bindManagedAuthorityScopedStop,
      retireManagedAuthorityUnconfirmedReservation,
    ]) {
      assert.throws(() => retire(Object.freeze({ ...originalRow })), {
        code: "activation_unconfirmed",
      });
    }
    let expected = [originalRow];
    if (fault === "reserve-occupied" || fault === "reserve-full") {
      expected = Array.from(
        { length: fault === "reserve-full" ? 64 : 1 },
        (_, i) => ({
          ...originalRow,
          activationId: "competing-activation-" + i,
          approvalId: "competing-approval-" + i,
          ...(fault === "reserve-full" ? {
            scope: { ...originalRow.scope, channelId: "private:other-" + i },
            sourceAudience: {
              ...originalRow.sourceAudience, externalChatId: "other-" + i,
            },
          } : {}),
        }),
      );
      await f.store.transact((s) => {
        s.managedRuntimeRoutes = { version: 1, activations: expected };
      });
    }
    closing = f.route.close();
    assert.equal(f.route.close(), closing);
    assert.equal(reentered, closing);
    if (fault === "reserve-late")
      assert.deepEqual(await f.input(f.event()), { status: "ignored" });
    else
      assert.throws(() => f.input(f.event()), { code: "managed_route_blocked" });
    await f.wait((s) => s.retired === 1);
    if (fault === "reserve-late") {
      assert.equal(f.store.snapshot().managedRuntimeRoutes, undefined);
      assert.equal((await f.command("snapshot")).closeRequested, false);
    }
    release.resolve();
    await assert.rejects(closing, { code: "activation_unconfirmed" });
    assert.equal(f.route.reserve(), original);
    const originalWorker = await f.wait((s) => s.closeRequested);
    assert.equal(originalWorker.opens, 0);
    assert.equal(originalWorker.submits, 0);
    assert.equal(f.legacy.length, 0);
    assert.deepEqual(forkActions, [
      [AUTHORITY_CHANNEL, "attach"],
      [AUTHORITY_CHANNEL, "retire"],
    ]);

    const restarted = new Store(f.store.file);
    await restarted.load();
    const saved = restarted.snapshot();
    assert.deepEqual(saved.managedRuntimeRoutes.activations, expected);
    if (fault === "reserve-emergency-write")
      assert.equal(saved.managedAuthorityFence, undefined);
    else
      assert.deepEqual(saved.managedAuthorityFence.blockedProjectIds, ["p"]);

    const runtime = new Runtime({ store: restarted });
    let legacy = 0;
    runtime.sessionInput = async () => {
      legacy++;
      return true;
    };
    const result = await runtime.incoming("p", f.event("restart", "/clear"));
    assert.deepEqual(result, { status: "ignored" });
    assert.equal(legacy, 0);
  } finally {
    release.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
    await f.command("releaseClose");
  }
}

const retainedScopedFault = process.env.CINGCING_TEST_SCOPED_STOP_FAULT;
const scopedFaultCase = "isolated unknown scoped stop keeps original Owner";
const reservationFaults = [
  "reserve-late", "reserve-lost", "reserve-occupied", "reserve-full",
  "reserve-emergency-write",
];
if (retainedScopedFault) {
  test(scopedFaultCase, { timeout: 24000 }, async (t) => {
    if (retainedScopedFault === "unexpected exit")
      return checkLateRouteClose(t, retainedScopedFault);
    if (reservationFaults.includes(retainedScopedFault))
      return exerciseUnconfirmedReservation(t, retainedScopedFault);
    assert(["child-ack", "before-rename", "after-rename"].includes(retainedScopedFault));
    const f = await setup(t, {
      drainFailure: "activation_unconfirmed",
      retainedScopedFailure: true,
    });
    assert.equal((await f.route.activate()).state, "enabled");
    const activationId = f.rows().activationId;
    await f.command("holdClose");
    let faulted = false;
    if (retainedScopedFault === "child-ack") await f.command("holdAck");
    else {
      const rename = fsPromises.rename;
      t.mock.method(fsPromises, "rename", async (src, dst) => {
        if (!faulted && dst === f.store.file) {
          const draft = JSON.parse(await readFile(src, "utf8"));
          if (draft.managedRuntimeRoutes?.activations[0].code === "closed") {
            faulted = true;
            if (retainedScopedFault === "after-rename") await rename(src, dst);
            throw Error("controlled scoped publication failure");
          }
        }
        return rename(src, dst);
      });
      syncBuiltinESMExports();
    }
    const closing = f.route.close();
    try {
      await assert.rejects(closing, { code: "activation_unconfirmed" });
      assert.equal(f.route.close(), closing);
      assert.deepEqual(f.store.snapshot().managedAuthorityFence.blockedProjectIds, ["p"]);
      assert.equal(f.rows().activationId, activationId);
      assert.deepEqual(await f.input(f.event()), { status: "ignored" });
      assert.equal(f.legacy.length, 0);
      await f.wait((s) => s.closeRequested);
      if (retainedScopedFault !== "child-ack") {
        assert.equal(faulted, true);
        assert.equal(f.rows().state, "blocked");
        assert.equal(
          JSON.parse(await readFile(f.store.file, "utf8")).managedRuntimeRoutes.activations[0].state,
          "blocked",
        );
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.command("releaseAck");
      await f.command("releaseClose");
    }
  });
} else {
  for (const fault of [
    "child-ack", "before-rename", "after-rename", ...reservationFaults, "unexpected exit",
  ]) {
    const name = fault === "unexpected exit"
      ? "route retirement refuses first close after unexpected exit"
      : `scoped stop ${fault} uncertainty keeps original Owner through emergency containment`;
    test(name, { timeout: 32000 }, async (t) => {
      const base = await fsPromises.mkdtemp(join(tmpdir(), "scoped-stop-fault-"));
      t.after(() => fsPromises.rm(base, { recursive: true, force: true }));
      const { stdout } = await promisify(childProcess.execFile)(
        process.execPath,
        [
          "--test", "--test-force-exit",
          ...(fault === "unexpected exit" ? ["--test-isolation=none"] : []),
          "--test-name-pattern=^" + scopedFaultCase + "$",
          fileURLToPath(import.meta.url),
        ],
        {
          timeout: 28000,
          env: {
            PATH: dirname(process.execPath) + ":/usr/bin:/bin",
            TMPDIR: base,
            CINGCING_TEST_SCOPED_STOP_FAULT: fault,
          },
        },
      );
      assert.match(stdout, /pass 1/);
    });
  }
}

test("legacy Agent request held across fence keeps original receipt and cannot grant managed freshness", async (t) => {
  const f = await setup(t),
    entered = deferred(),
    release = deferred();
  f.runtime.orca.send = async () => {
    entered.resolve();
    await release.promise;
    return { status: "input_accepted", requestId: "original-fake-receipt" };
  };
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "old",
      projectId: "p",
      source: f.event("old"),
      status: "queued",
      kind: "message",
      text: "old",
    }),
  );
  const work = f.runtime.flush();
  await entered.promise;
  assert.notEqual((await f.route.activate()).state, "enabled");
  release.resolve();
  await work;
  assert.equal(
    f.store.snapshot().deliveries[0].requestId,
    "original-fake-receipt",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});

test("equal foreign Core Store substituted on Runtime cannot launder source authority or write diagnostics", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const original = f.runtime.store;
  const path = join(f.base, "foreign-runtime.json");
  await writeFile(path, JSON.stringify(original.snapshot()));
  const foreign = new Store(path);
  await foreign.load();
  f.runtime.store = foreign;
  const old = original.snapshot(),
    foreignOld = foreign.snapshot();
  let code;
  try {
    const returned = f.input(f.event());
    await returned?.catch(() => {});
  } catch (e) {
    code = e.code;
  }
  assert.equal(code, "managed_route_blocked");
  assert.deepEqual(original.snapshot(), old);
  assert.deepEqual(foreign.snapshot(), foreignOld);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
  f.runtime.store = original;
  assert.throws(() => f.input(f.event("restored")), {
    code: "managed_route_blocked",
  });
});
test("replaceable Store transact cannot fabricate a durable managed intent acknowledgment", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const transact = f.store.transact;
  let fakeCalls = 0;
  f.store.transact = async () => {
    fakeCalls++;
  };
  try {
    await f.input(f.event());
    await f.wait((s) => s.submits === 1);
    assert.equal(f.rows().sources[0]?.state, "admitted");
    assert.equal(fakeCalls, 0);
  } finally {
    f.store.transact = transact;
  }
});
test("activation with no current connection persists only deny facts and never reopens the old lane", async (t) => {
  const f = await setup(t),
    connection = f.runtime.connections.get("p");
  f.runtime.connections.delete("p");
  assert.equal((await f.route.activate()).state, "blocked");
  assert.equal(f.rows().code, "activation_unconfirmed");
  f.runtime.connections.set("p", connection);
  await f.input(f.event());
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.equal(f.legacy.length, 0);
});
test("duplicate already waiting on original RPC cannot publish authorized success after retirement", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.command("holdDispatchRoute");
  const e = f.event("held"),
    first = f.input(e);
  await f.wait((s) => s.submits === 1);
  const duplicate = f.input(e);
  await f.relay.retire({ attachment: f.attachment, reason: "operator_stop" });
  await f.command("releaseRoute");
  assert.deepEqual(await first, { status: "ignored" });
  assert.deepEqual(await duplicate, { status: "ignored" });
  assert.equal(f.rows().sources[0].state, "admitted");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal(f.legacy.length, 0);
});
test("retirement during committed Core receipt preserves fact without a fresh authorized handler result", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  let retirement;
  const unsubscribe = f.store.subscribeCommitted(() => {
    if (!retirement && f.rows().sources[0]?.state === "admitted") {
      retirement = f.relay.retire({
        attachment: f.attachment,
        reason: "operator_stop",
      });
      void retirement.catch(() => {});
    }
  });
  t.after(unsubscribe);
  assert.deepEqual(await f.input(f.event()), { status: "ignored" });
  await retirement;
  assert.equal(f.rows().sources[0].state, "admitted");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
});
test("persisted managed fence is read from genuine Core state even with no consumer after restart", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const snapshot = f.store.snapshot,
    empty = snapshot.call(f.store);
  delete empty.managedRuntimeRoutes;
  f.store.snapshot = () => empty;
  let legacy = 0;
  const runtime = new Runtime({ store: f.store });
  runtime.sessionInput = async () => {
    legacy++;
    return true;
  };
  try {
    assert.deepEqual(await runtime.incoming("p", f.event("clear", "/clear")), {
      status: "ignored",
    });
    assert.equal(legacy, 0);
  } finally {
    f.store.snapshot = snapshot;
  }
});

for (const allBlocked of [false, true]) {
  for (const emptyActivations of [false, true]) {
    const scope = allBlocked ? "all projects" : "the listed project";
    const routes = emptyActivations ? "empty activations" : "no activation metadata";
    test(`durable authority fence blocks ${scope} with ${routes} before and after restart`, async (t) => {
      const dir = await fsPromises.mkdtemp(join(tmpdir(), "managed-legacy-fence-"));
      t.after(() => fsPromises.rm(dir, { recursive: true, force: true }));
      const file = join(dir, "core.json");
      const store = new Store(file);
      await store.load();
      await store.transact((s) => {
        for (const id of ["listed", "other"]) {
          s.projects.push(createProject({
            id,
            name: id,
            workspacePath: dir,
            worktreeId: "worktree-" + id,
            terminalHandle: "terminal-" + id,
            appId: "app-" + id,
            ownerId: "human",
          }));
        }
        s.managedAuthorityFence = {
          allBlocked,
          blockedProjectIds: allBlocked ? [] : ["listed"],
        };
        if (emptyActivations)
          s.managedRuntimeRoutes = { version: 1, activations: [] };
      });

      const observe = async (activeStore, phase) => {
        const sentTo = [];
        const runtime = new Runtime({
          store: activeStore,
          orca: {
            async send(project) {
              sentTo.push(project.id);
              return { status: "input_accepted" };
            },
          },
        });
        try {
          const statuses = [];
          for (const id of ["listed", "other"]) {
            const result = await runtime.incoming(id, {
              messageId: `${phase}-${id}`,
              actorId: "human",
              chatId: "owner-chat",
              chatType: "p2p",
              text: "ordinary legacy input",
            });
            statuses.push(result.status);
          }
          const receipts = activeStore.snapshot().deliveries
            .filter((row) => row.source?.messageId?.startsWith(phase + "-"))
            .map((row) => [row.projectId, row.status]);
          return { statuses, sentTo, receipts };
        } finally {
          await runtime.close();
        }
      };
      const live = await observe(store, "live");
      const reopened = new Store(file);
      await reopened.load();
      const restarted = await observe(reopened, "restarted");
      const expected = allBlocked
        ? { statuses: ["ignored", "ignored"], sentTo: [], receipts: [] }
        : {
            statuses: ["ignored", "received"],
            sentTo: ["other"],
            receipts: [["other", "input_accepted"]],
          };
      assert.deepEqual({ live, restarted }, { live: expected, restarted: expected });
    });
  }
}
test("registered source snapshot cannot be rerouted by a mutable incoming wrapper to another legacy chat", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  f.runtime.incoming = function (id, event, options) {
    return Runtime.prototype.incoming.call(
      this,
      id,
      { ...event, chatId: "group", chatType: "group", mentionedBot: true },
      options,
    );
  };
  assert.deepEqual(await f.input(f.event()), { status: "received" });
  assert.equal(f.legacy.length, 0);
  await f.wait((s) => s.submits === 1);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal(
    JSON.parse(
      f.sql.prepare("SELECT target_json FROM managed_send_targets").get()
        .target_json,
    ).externalChatId,
    "chat",
  );
});
test("held intent publication admits at most two private sources and overload joins one durable refusal", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  const rename = fsPromises.rename,
    entered = deferred(),
    release = deferred();
  let held = false;
  t.mock.method(fsPromises, "rename", async (src, dst) => {
    const next =
      dst === f.store.file ? JSON.parse(await readFile(src, "utf8")) : null;
    if (
      !held &&
      next?.managedRuntimeRoutes?.activations[0]?.sources.length === 1
    ) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  const observe = (p) =>
    p.then(
      (v) => v,
      (e) => ({ failed: e.code }),
    );
  try {
    const first = observe(f.input(f.event("one")));
    await entered.promise;
    const second = observe(f.input(f.event("two"))),
      overflow = ["three", "four", "five"].map((id) =>
        observe(f.input(f.event(id))),
      );
    release.resolve();
    const results = await Promise.all([first, second, ...overflow]);
    assert.deepEqual(results.slice(2), [
      { status: "ignored" },
      { status: "ignored" },
      { status: "ignored" },
    ]);
    assert.equal(f.rows().sources.length, 2);
    assert.equal(f.rows().code, "capacity_exhausted");
    assert.equal(f.legacy.length, 0);
  } finally {
    release.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("activation single-flight is installed before a trusted Store write-gate callback can reenter", async (t) => {
  let f,
    armed = false,
    nested;
  // This is deliberately fake write-gate assembly, not a physical writer proof.
  const writeGate = {
    runWrite(fn) {
      if (armed) {
        armed = false;
        nested = f.route.activate();
        void nested.catch(() => {});
      }
      return fn();
    },
  };
  f = await setup(t, { writeGate });
  armed = true;
  const first = f.route.activate();
  assert.equal(nested, first);
  assert.equal((await first).state, "enabled");
  assert.equal((await nested).state, "enabled");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    1,
  );
});

// Lifecycle review: a registered pre-activation native command is owned I/O,
// even when every durable legacy row is later pruned from the Core store.
for (const command of ["/clear", "/new"])
  for (const outcome of ["rejected", "uncertain", "unknown"])
    test(`native command ${command} ${outcome} remains unconfirmed after Core pruning`, async (t) => {
      const f = await setup(t, { mount: false });
      let calls = 0;
      f.runtime.orca.command = async (_project, text) => {
        calls++;
        assert.equal(text, command);
        if (outcome === "rejected") throw Error("fixed synthetic command failure");
        return { status: outcome };
      };
      await f.input(f.event("old-command", command));
      assert.equal(calls, 1);
      await f.store.transact((s) => {
        s.messages = [];
        s.events = [];
        s.deliveries = [];
      });
      assert.ok(f.store.snapshot().projects[0].nativeResetFences.owner);
      const route = f.makeRoute();
      assert.notEqual((await route.activate()).state, "enabled");
      assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n, 0);
      assert.equal((await f.command("snapshot")).submits, 0);
      assert.equal(calls, 1, "unknown command is never replayed");
    });

test("held native command prevents activation even with pruned Core rows", async (t) => {
  const f = await setup(t, { mount: false }), entered = deferred(), release = deferred();
  f.runtime.orca.command = async () => {
    entered.resolve();
    await release.promise;
    return { status: "input_accepted", requestId: "original-command-receipt" };
  };
  const work = f.input(f.event("held-command", "/clear"));
  const settled = work.then(() => null, (error) => error);
  t.after(async () => { release.resolve(); await settled; });
  await entered.promise;
  await f.store.transact((s) => {
    s.messages = []; s.events = []; s.deliveries = [];
  });
  const route = f.makeRoute();
  assert.notEqual((await route.activate()).state, "enabled");
  release.resolve();
  // Pruning the original delivery prevents recording its late receipt. That
  // failure is observed, never converted to new managed authorization.
  assert.ok(await settled);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n, 0);
});

test("known blocked native command receipt does not retain unknown I/O after Core pruning", async (t) => {
  const f = await setup(t, { mount: false });
  f.runtime.orca.command = async () => ({ status: "blocked", errorCode: "terminal_binding_missing" });
  await f.input(f.event("blocked-command", "/new"));
  await f.store.transact((s) => { s.messages = []; s.events = []; s.deliveries = []; });
  assert.equal(f.store.snapshot().projects[0].nativeResetFences, undefined);
  const route = f.makeRoute();
  assert.equal((await route.activate()).state, "enabled");
  assert.equal(f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n, 1);
  assert.equal((await f.command("snapshot")).submits, 0);
});

test("a successful business revocation after scoped closure does not leave a second durable reason on R5", async (t) => {
  const f = await setup(t);
  await f.route.activate();
  await f.route.close();
  const before = f.store.snapshot();
  const view = () => f.sql.prepare("SELECT * FROM managed_enrollment_lifecycle").all();
  const prior = view();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].state, "revoked");
  assert.equal(before.managedRuntimeRoutes.activations[0].code, "closed");
  const outcome = f.approvals.transition({ approvalId: f.record.approvalId, status: "revoked" });
  assert.equal(outcome.status, "revoked");
  assert.deepEqual(view(), prior);
  assert.deepEqual(f.store.snapshot(), before);
});
