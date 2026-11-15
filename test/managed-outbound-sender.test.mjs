import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { FeishuRestClient } from "../src/feishu-rest.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../src/plugin-owner.mjs";
const implementation = await import("../src/managed-outbound-sender.mjs").catch(
  (e) => {
    if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
    return {};
  },
);
const receipt = { code: 0, data: { message_id: "SYNTHETIC_SDK_MESSAGE" } };
function deferred(value) {
  let yes, no;
  const promise = new Promise((a, b) => {
    yes = a;
    no = b;
  });
  promise.catch(() => {});
  return { promise, resolve: (v = value) => yes(v), reject: no };
}
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn) {
  const end = Date.now() + 7000;
  while (!fn()) {
    assert(Date.now() < end, "controlled boundary");
    await tick();
  }
}
export async function fixture(t, options = {}) {
  const base =
      options.base ?? (await mkdtemp(join(tmpdir(), "managed-sender-"))),
    ns = join(base, "namespace"),
    state = join(base, "state"),
    workspace = join(base, "workspace");
  await mkdir(workspace, { recursive: true });
  const platform = {},
    migration = {},
    resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (e) => e === platform,
      verifyMigrationEvidence: (e) => e === migration,
    }),
    domain = await resolver.resolveOwnerDomain({
      namespaceOwnerRoot: ns,
      stateDirectory: state,
    }),
    qualification = resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: platform,
      migrationEvidence: migration,
    });
  const store = new ConversationStore(join(base, "canonical.sqlite")),
    sql = new DatabaseSync(join(base, "canonical.sqlite")),
    runtimeOwner = "synthetic-runtime",
    scope = { projectId: "p", channelId: "channel", agentId: "agent" };
  for (const agentId of ["owner", "agent"])
    store.registerAgent({ projectId: "p", agentId });
  store.registerChannel({
    projectId: "p",
    channelId: "channel",
    kind: "group",
    mainAgentId: "owner",
  });
  const ctl = store.managedExecutorState({ runtimeOwner }),
    ledger = store.ownedSessions({ runtimeOwner }),
    outbound = store.managedOutboundState({ runtimeOwner });
  const enrollment = ctl.enroll({
    scope,
    approvalId: "approval",
    authorizationVersion: 3,
    workspacePath: workspace,
    providerProfileId: "offline-fixture",
  });
  ctl.reserveLaunch({
    enrollmentId: enrollment.enrollmentId,
    launchId: "launch",
  });
  const session = ledger.createSession(scope, {
      provider: "codex",
      providerSessionId: "synthetic-thread",
      capabilityVersion: "v1",
      contractVersion: "v1",
      creationReceiptId: "created",
      origin: "new-owned",
      accessMode: "read-only",
    }),
    proof = {
      sessionId: session.id,
      generation: session.generation,
      ownershipEpoch: session.ownershipEpoch,
    };
  ledger.confirmContract(scope, proof, {
    contractVersion: "v1",
    receiptId: "contract",
  });
  function completed(key = "one") {
    const a = ctl.admit({
      enrollmentId: enrollment.enrollmentId,
      authorizationVersion: 3,
      sourceKey: key,
      actorId: "actor",
      body: "Current input",
      references: [],
      target: { ownerId: "original-owner", endpointId: "original-endpoint" },
      sendTarget: {
        approvalId: "approval",
        approvalRevision: 7,
        appId: "original-app",
        brand: "feishu",
        externalChatId: "original-chat",
        chatType: "group",
        targetId: "original-agent-target",
        bindingRevision: 0,
      },
    });
    ctl.bindSession({ dispatchId: a.dispatchId, launchId: "launch", ...proof });
    const { turn } = ledger.prepareTurn(scope, proof, {
      taskId: a.taskId,
      messageId: a.messageId,
      references: [],
    });
    ledger.markSubmitting(scope, proof, {
      turnId: turn.id,
      submissionId: `submit:${key}`,
    });
    ledger.acceptTurn(scope, proof, {
      turnId: turn.id,
      submissionId: `submit:${key}`,
      providerTurnId: `provider:${key}`,
      receiptId: `accepted:${key}`,
    });
    return ledger.completeTurn(scope, proof, {
      turnId: turn.id,
      providerTurnId: `provider:${key}`,
      receiptId: `final:${key}`,
      result: { text: "Final result" },
    }).outbox;
  }
  const outbox = completed(),
    target = outbound.readStatus({ outboxId: outbox.id }).target,
    f = {
      base,
      domain,
      qualification,
      store,
      sql,
      outbound,
      ctl,
      enrollment,
      outbox,
      target,
      completed,
      controls: [],
      calls: [],
      factoryCalls: 0,
      prepareCalls: 0,
      current: true,
    };
  let owner;
  if (t)
    t.after(async () => {
      for (const d of f.controls) d.resolve();
      await f.sender?.close();
      await owner?.close();
      sql.close();
      store.close();
      await rm(base, { recursive: true, force: true });
    });
  owner = await acquirePluginOwner({
    domain,
    qualification,
    shutdown: {
      stopAdmission() {
        f.sender?.fence();
      },
      async drainOwnedWork() {
        await f.sender?.close();
      },
      async stopWsAndConfirm() {},
      async persistFinalFacts() {},
      async sealAndDrain() {},
      assertReleaseReady() {},
    },
  });
  f.owner = owner;
  const sdk = {
    AppType: { SelfBuild: 0 },
    Client: class {
      constructor() {
        this.im = {
          message: {
            create(args) {
              f.calls.push(args);
              f.onSdk?.();
              return f.sdkResult
                ? f.sdkResult()
                : Promise.resolve(
                    f.calls.length === 1
                      ? receipt
                      : {
                          code: 0,
                          data: {
                            message_id: `SYNTHETIC_SDK_${f.calls.length}`,
                          },
                        },
                  );
            },
          },
        };
      }
    },
  };
  f.source = {
    createRest({ ownRequest }) {
      f.factoryCalls++;
      const rest = new FeishuRestClient({
        appId: "original-app",
        appSecret: "SYNTHETIC_SECRET",
        sdk,
        ownRequest,
      });
      f.rest = rest;
      return { receiver: rest, sendText: rest.sendText };
    },
    prepare: () => {
      f.prepareCalls++;
      return f.prepareGate?.promise ?? Promise.resolve();
    },
    assertCurrent: (t) => {
      {
        const { sourceKey, ...rest } = t,
          { sourceKey: old, ...expected } = f.target;
        assert.deepEqual(rest, expected);
      }
      f.onCurrent?.();
      if (!f.current) throw Error("SYNTHETIC_REVOKED");
    },
    assertDispatchCurrent: (t) => {
      {
        const { sourceKey, ...rest } = t,
          { sourceKey: old, ...expected } = f.target;
        assert.deepEqual(rest, expected);
      }
      f.onFinal?.();
      if (!f.current) throw Error("SYNTHETIC_REVOKED");
    },
  };
  f.create = function (source) {
    if (arguments.length === 0) source = f.source;
    assert.equal(
      typeof implementation.createManagedOutboundSender,
      "function",
      "C2 factory must exist before the sender tests proceed",
    );
    return (f.sender = implementation.createManagedOutboundSender({
      owner,
      domain,
      outbound,
      source,
    }));
  };
  return f;
}
if (!process.argv.includes("managed-sender-child")) {
  test("missing source fails closed without C1 claim or REST construction", async (t) => {
    const f = await fixture(t);
    assert.throws(() => f.create(undefined), { code: "source_unqualified" });
    assert.equal(f.factoryCalls, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "pending",
    );
  });
  test("canonical permission precedes one actual REST invocation on immutable original chat/UUID", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    f.onSdk = () => {
      assert.equal(
        f.outbound.readStatus({ outboxId: f.outbox.id }).state,
        "sending",
      );
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get()
          .n,
        1,
      );
    };
    const result = await sender.send({ outboxId: f.outbox.id });
    assert.equal(result.status, "sent");
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].params.receive_id_type, "chat_id");
    assert.equal(f.calls[0].data.receive_id, "original-chat");
    assert.equal(f.calls[0].data.uuid, f.outbox.id);
    assert.equal(JSON.parse(f.calls[0].data.content).text, "Final result");
    await sender.send({ outboxId: f.outbox.id });
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).externalMessageId,
      "SYNTHETIC_SDK_MESSAGE",
    );
  });
  test("queued authorization loss refuses before SDK and never changes recipient", async (t) => {
    const f = await fixture(t),
      d = deferred();
    f.controls.push(d);
    f.prepareGate = d;
    const sender = f.create(),
      result = sender.send({ outboxId: f.outbox.id });
    await until(() => f.prepareCalls === 1);
    f.current = false;
    d.resolve();
    assert.equal((await result).status, "not_sent");
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
  });
  test("in-flight exact SDK receipt persists after revoke and normal Owner close joins it", async (t) => {
    const f = await fixture(t),
      d = deferred(receipt);
    f.controls.push(d);
    f.sdkResult = () => d.promise;
    const sender = f.create(),
      sending = sender.send({ outboxId: f.outbox.id });
    await until(() => f.calls.length === 1);
    f.current = false;
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await tick();
    assert.equal(closed, false);
    d.resolve();
    assert.equal((await sending).status, "sent");
    await closing;
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sent",
    );
    assert.equal(f.calls.length, 1);
  });
  test("public REST timeout is not underlying cessation and its late actual receipt is not discarded", async (t) => {
    const f = await fixture(t),
      d = deferred(receipt);
    f.controls.push(d);
    f.sdkResult = () => d.promise;
    const sender = f.create();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sending = sender.send({ outboxId: f.outbox.id });
    await until(() => f.calls.length === 1);
    t.mock.timers.tick(20000);
    assert.equal((await sending).status, "uncertain");
    t.mock.timers.reset();
    assert.equal(
      (await sender.retryPersistence({ outboxId: f.outbox.id })).status,
      "uncertain",
      "persisting timeout metadata cannot prove that the pending SDK did not send",
    );
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await tick();
    assert.equal(closed, false);
    d.resolve();
    await closing;
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sent",
    );
    assert.equal(f.calls.length, 1);
  });
  test("queued public timeout uses exact REST non-entry evidence and performs zero late SDK calls", async (t) => {
    const f = await fixture(t),
      d = deferred();
    f.controls.push(d);
    f.prepareGate = d;
    const sender = f.create();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sending = sender.send({ outboxId: f.outbox.id });
    await until(() => f.prepareCalls === 1);
    t.mock.timers.tick(20000);
    assert.equal((await sending).status, "uncertain");
    t.mock.timers.reset();
    d.resolve();
    await sender.close();
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
  });
  test("captured ports and exact sendText receiver ignore later getters or field replacement", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    let traps = 0;
    for (const key of [
      "prepare",
      "assertCurrent",
      "assertDispatchCurrent",
      "createRest",
    ])
      Object.defineProperty(f.source, key, {
        get() {
          traps++;
          throw Error("PRIVATE");
        },
      });
    Object.defineProperty(f.rest, "sendText", {
      get() {
        traps++;
        throw Error("PRIVATE");
      },
    });
    assert.equal((await sender.send({ outboxId: f.outbox.id })).status, "sent");
    assert.equal(traps, 0);
    assert.equal(f.calls.length, 1);
  });
  test("same outbox concurrent callers share one operation and one SDK request", async (t) => {
    const f = await fixture(t),
      d = deferred(receipt);
    f.controls.push(d);
    f.sdkResult = () => d.promise;
    const sender = f.create(),
      a = sender.send({ outboxId: f.outbox.id }),
      b = sender.send({ outboxId: f.outbox.id });
    assert.equal(a, b);
    await until(() => f.calls.length === 1);
    d.resolve();
    assert.equal((await a).status, "sent");
    assert.equal((await b).status, "sent");
    assert.equal(f.calls.length, 1);
  });
  test("two fixed records and durable slots are reserved before effects, third work refuses", async (t) => {
    const f = await fixture(t),
      two = f.completed("two"),
      three = f.completed("three"),
      d = deferred();
    f.controls.push(d);
    f.prepareGate = d;
    const sender = f.create(),
      a = sender.send({ outboxId: f.outbox.id }),
      b = sender.send({ outboxId: two.id });
    await until(() => f.prepareCalls === 2);
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
      2,
    );
    await assert.rejects(sender.send({ outboxId: three.id }), {
      code: "capacity_exhausted",
    });
    d.resolve();
    assert.equal((await a).status, "sent");
    assert.equal((await b).status, "sent");
    assert.equal(f.calls.length, 2);
  });
  test("lost beginAttempt commit reply produces no send and no renewed permission", async (t) => {
    const f = await fixture(t),
      sender = f.create(),
      exec = DatabaseSync.prototype.exec;
    let armed = true;
    DatabaseSync.prototype.exec = function (sql) {
      if (armed && sql === "COMMIT") {
        armed = false;
        Reflect.apply(exec, this, [sql]);
        throw Error("PRIVATE_COMMIT_REPLY");
      }
      return Reflect.apply(exec, this, [sql]);
    };
    let r;
    try {
      r = await sender.send({ outboxId: f.outbox.id });
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
    assert.equal(r.status, "not_sent");
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
    await sender.send({ outboxId: f.outbox.id });
    assert.equal(f.calls.length, 0);
  });
  test("lost actual receipt commit reply queries the exact durable receipt without retrying SDK", async (t) => {
    const f = await fixture(t),
      sender = f.create(),
      exec = DatabaseSync.prototype.exec;
    let armed = false;
    f.onSdk = () => {
      armed = true;
    };
    DatabaseSync.prototype.exec = function (sql) {
      if (armed && sql === "COMMIT") {
        armed = false;
        Reflect.apply(exec, this, [sql]);
        throw Error("PRIVATE_RECEIPT_REPLY");
      }
      return Reflect.apply(exec, this, [sql]);
    };
    let r;
    try {
      r = await sender.send({ outboxId: f.outbox.id });
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
    assert.equal(r.status, "sent");
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sent",
    );
  });
  test("actual persistence failure retains bounded owned receipt through close until exact metadata retry", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    f.sql.exec(
      "CREATE TRIGGER fail_receipt BEFORE UPDATE ON managed_deliveries WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'PRIVATE_STORAGE');END",
    );
    const r = await sender.send({ outboxId: f.outbox.id });
    assert.equal(r.status, "durability_unknown");
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sending",
    );
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
      1,
    );
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await tick();
    assert.equal(closed, false);
    await assert.rejects(
      sender.retryPersistence({
        outboxId: f.outbox.id,
        receipt: { messageId: "forged" },
      }),
      { code: "invalid_arguments" },
    );
    f.sql.exec("DROP TRIGGER fail_receipt");
    assert.equal(
      (await sender.retryPersistence({ outboxId: f.outbox.id })).status,
      "sent",
    );
    await closing;
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sent",
    );
  });
  test("retry after proven local guard refusal remains not_sent without any SDK invocation", async (t) => {
    const f = await fixture(t),
      d = deferred();
    f.controls.push(d);
    f.prepareGate = d;
    const sender = f.create();
    f.sql.exec(
      "CREATE TRIGGER fail_refusal BEFORE UPDATE ON managed_deliveries WHEN NEW.state='uncertain' BEGIN SELECT RAISE(ABORT,'PRIVATE_STORAGE');END",
    );
    const sending = sender.send({ outboxId: f.outbox.id });
    await until(() => f.prepareCalls === 1);
    f.current = false;
    d.resolve();
    assert.equal((await sending).status, "durability_unknown");
    assert.equal(f.calls.length, 0);
    f.sql.exec("DROP TRIGGER fail_refusal");
    assert.equal(
      (await sender.retryPersistence({ outboxId: f.outbox.id })).status,
      "not_sent",
    );
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
    assert.equal(f.calls.length, 0);
  });
  test("retry of rejected dispatched request metadata remains uncertain after storage recovers", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    f.sdkResult = () => Promise.reject(Error("PRIVATE_DISPATCHED_REJECTION"));
    f.sql.exec(
      "CREATE TRIGGER fail_uncertain BEFORE UPDATE ON managed_deliveries WHEN NEW.state='uncertain' BEGIN SELECT RAISE(ABORT,'PRIVATE_STORAGE');END",
    );
    const result = await sender.send({ outboxId: f.outbox.id });
    assert.equal(result.status, "durability_unknown");
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "sending",
    );
    f.sql.exec("DROP TRIGGER fail_uncertain");
    const retried = await sender.retryPersistence({ outboxId: f.outbox.id });
    assert.equal(
      retried.status,
      "uncertain",
      "a settled SDK rejection does not prove no remote effect",
    );
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
    await assert.rejects(sender.send({ outboxId: f.outbox.id }), {
      code: "sender_closed",
    });
    assert.equal(f.calls.length, 1);
  });
  for (const kind of [
    "missing",
    "malformed",
    "native-rejection",
    "mutable-then",
  ])
    test(`observable SDK ${kind} is not sent and never replays`, async (t) => {
      const f = await fixture(t);
      let thenCalls = 0;
      f.sdkResult = () => {
        if (kind === "native-rejection")
          return Promise.reject(Error("PRIVATE_SDK_ERROR"));
        const raw =
          kind === "missing"
            ? { code: 0, data: {} }
            : kind === "malformed"
              ? { code: 0, data: { message_id: { text: "forged" } } }
              : { code: 0, data: { message_id: "candidate" } };
        const p = Promise.resolve(raw);
        if (kind === "mutable-then")
          raw.then = (resolve) => {
            thenCalls++;
            resolve(receipt);
          };
        return p;
      };
      const sender = f.create(),
        r = await sender.send({ outboxId: f.outbox.id });
      assert.equal(r.status, "uncertain");
      assert.equal(
        f.outbound.readStatus({ outboxId: f.outbox.id }).state,
        "uncertain",
      );
      assert.equal(thenCalls, 0);
      await sender.send({ outboxId: f.outbox.id });
      assert.equal(f.calls.length, 1);
    });
  for (const mode of [
    "sdk-void",
    "sdk-throw",
    "sdk-poison",
    "sdk-thrown-poison",
    "prepare-throw",
    "guard-nonvoid",
    "public-forgery",
    "public-poison",
  ])
    test(
      `unknown ${mode} keeps actual Owner despite public result`,
      { timeout: 20000 },
      async () => {
        const base = await mkdtemp(join(tmpdir(), "c2-unknown-")),
          code = `
import assert from 'node:assert/strict';
import {fixture} from ${JSON.stringify(import.meta.url)};
import {acquirePluginOwner} from ${JSON.stringify(new URL("../src/plugin-owner.mjs", import.meta.url).href)};
const f=await fixture(null,{base:${JSON.stringify(base)}}),mode=${JSON.stringify(mode)};
const original=Promise.reject(Error('PRIVATE_ORIGINAL'));Reflect.apply(Promise.prototype.then,original,[()=>{},()=>{}]);Object.defineProperty(original,'constructor',{get(){throw Error('PRIVATE_OBSERVER');}});
let thenCalls=0;
if(mode==='sdk-void')f.sdkResult=()=>undefined;
if(mode==='sdk-throw')f.sdkResult=()=>{throw Error('PRIVATE_SDK_THROW');};
if(mode==='sdk-poison')f.sdkResult=()=>original;
if(mode==='sdk-thrown-poison')f.sdkResult=()=>{throw original;};
if(mode==='prepare-throw')f.source.prepare=()=>{throw original;};
if(mode==='guard-nonvoid')f.source.assertDispatchCurrent=()=>original;
if(mode.startsWith('public-'))f.source.createRest=()=>{let raw={messageId:'forged'};const p=mode==='public-poison'?original:Promise.resolve(raw);if(mode==='public-forgery')raw.then=resolve=>{thenCalls++;resolve();};return {receiver:{},sendText:()=>p};};
const sender=f.create(),r=await sender.send({outboxId:f.outbox.id});assert.equal(r.status,'source_unknown');assert.equal(thenCalls,0);
await assert.rejects(sender.close(),{code:'source_unknown'});await assert.rejects(f.owner.close(),{code:'owner_cleanup_unconfirmed'});
await assert.rejects(acquirePluginOwner({domain:f.domain,qualification:f.qualification,shutdown:{stopAdmission(){},async drainOwnedWork(){},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}}}),{code:'owner_busy'});
console.log(JSON.stringify({status:r.status,sdkCalls:f.calls.length,retained:true,thenCalls}));process.exit(0);
`;
        try {
          const result = await promisify(execFile)(
            process.execPath,
            [
              "--input-type=module",
              "--eval",
              code,
              "--",
              "managed-sender-child",
            ],
            {
              env: {},
              timeout: 15000,
              killSignal: "SIGKILL",
              maxBuffer: 65536,
            },
          );
          assert(!result.stderr.includes("PRIVATE_"));
          assert.equal(
            JSON.parse(result.stdout.trim().split("\n").at(-1)).retained,
            true,
          );
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    );

  test("descriptor-safe source capture refuses accessors/booleans before factory effects", async (t) => {
    const f = await fixture(t);
    let getters = 0;
    const src = { ...f.source };
    Object.defineProperty(src, "assertCurrent", {
      get() {
        getters++;
        throw Error("PRIVATE");
      },
    });
    assert.throws(() => f.create(src), { code: "source_unqualified" });
    assert.throws(() => f.create({ ...f.source, ready: true }), {
      code: "source_unqualified",
    });
    assert.equal(getters, 0);
    assert.equal(f.factoryCalls, 0);
  });
  test("SDK method getter revocation is rechecked before the exact captured invocation", async (t) => {
    const f = await fixture(t),
      sender = f.create(),
      fn = f.rest.client.im.message.create;
    Object.defineProperty(f.rest.client.im.message, "create", {
      get() {
        f.current = false;
        return fn;
      },
    });
    assert.equal(
      (await sender.send({ outboxId: f.outbox.id })).status,
      "not_sent",
    );
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).state,
      "uncertain",
    );
  });
  test("close during a queued prepare owns the original and refuses its later dispatch", async (t) => {
    const f = await fixture(t),
      d = deferred();
    f.controls.push(d);
    f.prepareGate = d;
    const sender = f.create(),
      result = sender.send({ outboxId: f.outbox.id });
    await until(() => f.prepareCalls === 1);
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await tick();
    assert.equal(closed, false);
    d.resolve();
    assert.equal((await result).status, "not_sent");
    await closing;
    assert.equal(f.calls.length, 0);
  });
  test("synchronous guard close and true send reentry never enter a new SDK operation", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    let rejected;
    f.onCurrent = () => {
      f.onCurrent = null;
      rejected = sender.send({ outboxId: f.outbox.id });
    };
    assert.equal(
      (await sender.send({ outboxId: f.outbox.id })).status,
      "not_sent",
    );
    await assert.rejects(rejected, { code: "source_reentry" });
    assert.equal(f.calls.length, 0);
  });
  test("target changes and caller-supplied recipient/UUID cannot redirect the original result", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    await assert.rejects(
      sender.send({ outboxId: f.outbox.id, chatId: "forged", uuid: "new" }),
    );
    f.target = { ...f.target, externalChatId: "changed-selection" };
    assert.equal(
      (await sender.send({ outboxId: f.outbox.id })).status,
      "not_sent",
    );
    assert.equal(f.calls.length, 0);
    assert.equal(
      f.outbound.readStatus({ outboxId: f.outbox.id }).target.externalChatId,
      "original-chat",
    );
  });
  test("old captured REST and sender callbacks cannot send after an actual successor acquires domain", async (t) => {
    const f = await fixture(t),
      sender = f.create();
    await sender.send({ outboxId: f.outbox.id });
    await f.owner.close();
    const next = await acquirePluginOwner({
      domain: f.domain,
      qualification: f.qualification,
      shutdown: {
        stopAdmission() {},
        async drainOwnedWork() {},
        async stopWsAndConfirm() {},
        async persistFinalFacts() {},
        async sealAndDrain() {},
        assertReleaseReady() {},
      },
    });
    try {
      await assert.rejects(sender.send({ outboxId: f.outbox.id }), {
        code: "sender_closed",
      });
      await assert.rejects(f.rest.sendText({ receiveId: "old", text: "old" }));
      assert.equal(f.calls.length, 1);
    } finally {
      await next.close();
    }
  });
}
