import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  readFile,
  mkdir,
  writeFile,
  chmod,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { panelSnapshot } from "../src/panel-snapshot.mjs";
import { NativeSessionAdapter } from "../src/native.mjs";
import * as feishuSdk from "@larksuiteoapi/node-sdk";
import { FeishuConnection } from "../src/feishu.mjs";
import {
  createFeishuEgressDiagnostic,
  observeFeishuEgressHttp,
} from "../src/feishu-egress-diagnostics.mjs";

async function fixture(t, { git = true, dailyRetrospective } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-test-"));
  if (git) execFileSync("git", ["init", "--quiet", dir]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const prompts = [];
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      // Production receipt shape: the real Feishu create-card receipt names
      // the chat the card landed in (data.chat_id) alongside message_id.
      // Keeping the default honest is what exposed the cross-family chatId
      // write (fix round 3, B1-新) and keeps it exposed.
      return { messageId: "om-" + sent.length, chatId: "oc-dm-owner" };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 10, 9, 4);
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        prompts.push({ p, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
    dailyRetrospective,
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  await runtime.bind({
    id: "p1",
    name: "项目一",
    workspacePath: dir,
    worktreeId: "r::" + dir,
    terminalHandle: "term1",
    harness: "codex",
    appId: "cli_1",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  // Tests below observe activity after the automatic initial greeting.
  sent.length = 0;
  return {
    runtime,
    store,
    dir,
    sent,
    prompts,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("Feishu egress diagnostics distinguish token, message and receipt failures without disclosure", async (t) => {
  const cases = [
    [
      "token_http",
      ["token"],
      [
        ["token_cache", "miss"],
        ["token_http", "rejected"],
      ],
    ],
    [
      "token_business",
      ["token"],
      [
        ["token_cache", "miss"],
        ["token_http", "returned"],
      ],
    ],
    [
      "message_http",
      ["token", "message"],
      [
        ["token_cache", "miss"],
        ["token_http", "returned"],
        ["message_http", "rejected"],
      ],
    ],
    [
      "receipt_commit",
      ["token", "message"],
      [
        ["token_cache", "miss"],
        ["token_http", "returned"],
        ["message_http", "returned"],
        ["receipt_commit", "failed"],
      ],
    ],
    [
      "cache_hit",
      ["message"],
      [
        ["token_cache", "hit"],
        ["message_http", "returned"],
        ["receipt_commit", "committed"],
      ],
    ],
    [
      "post_commit_on_change",
      ["token", "message"],
      [
        ["token_cache", "miss"],
        ["token_http", "returned"],
        ["message_http", "returned"],
        ["receipt_commit", "committed"],
      ],
    ],
  ];
  for (const [failure, expectedCalls, expectedStages] of cases) {
    await t.test(failure, async (t) => {
      const f = await fixture(t, { git: false });
      const queueId = "85352e95-da85-4e52-8576-bbe8519bc52c";
      const sentinel = "EGRESS_OMIT_FROM_DIAGNOSTICS";
      const calls = [];
      const rejected = (code) =>
        Object.assign(new Error(sentinel), {
          code,
          config: {
            url: `https://example.invalid/?secret=${sentinel}`,
            headers: { Authorization: sentinel },
          },
          response: { status: 503, data: { code: 71001, msg: sentinel } },
        });
      const http = {
        async post(url) {
          assert.equal(
            url,
            "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
          );
          calls.push("token");
          if (failure === "token_http") throw rejected("ECONNRESET");
          if (failure === "token_business")
            return { code: 71002, msg: sentinel };
          return { code: 0, tenant_access_token: sentinel, expire: 7200 };
        },
        async request(options) {
          assert.equal(
            options.url,
            "https://open.feishu.cn/open-apis/im/v1/messages",
          );
          assert.equal(options.method, "POST");
          assert.equal(options.headers.Authorization, `Bearer ${sentinel}`);
          assert.equal(options.data.uuid, queueId);
          assert.match(options.data.content, new RegExp(sentinel));
          calls.push("message");
          if (failure === "message_http") throw rejected(sentinel);
          return { code: 0, data: { message_id: sentinel } };
        },
      };
      const appId = `diagnostic_${failure}`;
      if (failure === "cache_hit")
        await feishuSdk.internalCache.set(
          feishuSdk.CTenantAccessToken,
          sentinel,
          Date.now() + 30000,
          { namespace: appId },
        );
      const connection = new FeishuConnection({
        appId,
        appSecret: sentinel,
        sdk: {
          ...feishuSdk,
          defaultHttpInstance: http,
          Client: class extends feishuSdk.Client {
            constructor(options) {
              assert.equal(
                options.logger.error(new Error(sentinel)),
                undefined,
              );
              super({ ...options, httpInstance: options.httpInstance ?? http });
            }
          },
        },
      });
      f.runtime.connections.set("p1", connection);
      await f.store.transact((s) =>
        s.messages.push({
          id: queueId,
          projectId: "p1",
          direction: "outbound",
          kind: "message",
          purpose: "progress",
          text: sentinel,
          status: "queued",
          urgency: "normal",
          createdAt: f.runtime.clock(),
        }),
      );
      if (failure === "receipt_commit") {
        const transact = f.store.transact.bind(f.store);
        f.store.transact = (fn) =>
          transact(async (state) => {
            const result = await fn(state);
            if (state.messages.find((m) => m.id === queueId).status === "sent")
              throw Object.assign(new Error(sentinel), { code: "ENOSPC" });
            return result;
          });
      }
      let sawCommittedReceipt = false;
      if (failure === "post_commit_on_change") {
        f.runtime.onChange = () => {
          const row = f.store.snapshot().messages.find((m) => m.id === queueId);
          if (row.status !== "sent" || sawCommittedReceipt) return;
          sawCommittedReceipt = true;
          assert.equal(row.externalId, sentinel);
          assert.equal(row.egressDiagnostic?.stages.at(-1).outcome, "committed");
          throw new Error(sentinel);
        };
      }
      await f.runtime.flushMessagesNow();
      await f.runtime.flushMessagesNow();
      assert.deepEqual(calls, expectedCalls);
      const { messages } = JSON.parse(await readFile(f.store.file, "utf8"));
      const row = messages.find((m) => m.id === queueId);
      assert.equal(row.status, failure === "cache_hit" ? "sent" : "uncertain");
      if (failure === "receipt_commit") assert.equal(row.errorCode, "UNKNOWN");
      if (failure === "post_commit_on_change") {
        assert.equal(sawCommittedReceipt, true);
        assert.equal(row.externalId, sentinel);
        assert.equal(row.errorCode, "UNKNOWN");
        assert.equal(row.egressDiagnostic?.stages.at(-1).receiptPresent, true);
      } else if (failure !== "cache_hit") {
        assert.equal(row.externalId, undefined);
      }
      const diagnostic = row.egressDiagnostic;
      assert.equal(diagnostic?.queueId, queueId);
      assert.deepEqual(Object.keys(diagnostic).sort(), ["queueId", "stages"]);
      assert.deepEqual(
        diagnostic.stages.map(({ stage, outcome }) => [stage, outcome]),
        expectedStages,
      );
      for (const item of diagnostic.stages) {
        assert(item.elapsedMs >= 0 && Number.isSafeInteger(item.elapsedMs));
        assert(
          Object.keys(item).every((key) =>
            [
              "stage",
              "outcome",
              "elapsedMs",
              "errno",
              "httpStatus",
              "apiCode",
              "receiptPresent",
            ].includes(key),
          ),
        );
      }
      const last = diagnostic.stages.at(-1);
      if (failure === "token_http")
        assert.deepEqual(
          [last.errno, last.httpStatus, last.apiCode],
          ["ECONNRESET", 503, 71001],
        );
      if (failure === "message_http")
        assert.deepEqual(
          [last.errno, last.httpStatus, last.apiCode],
          [undefined, 503, 71001],
        );
      if (failure === "token_business") {
        assert.equal(last.apiCode, 71002);
        assert.equal(row.errorCode, "TRANSPORT_ERROR");
      }
      if (failure === "receipt_commit")
        assert.deepEqual([last.errno, last.receiptPresent], ["ENOSPC", true]);
      assert.doesNotMatch(
        JSON.stringify(diagnostic),
        /EGRESS_OMIT_FROM_DIAGNOSTICS|example\.invalid|Authorization/,
      );
    });
  }
});

test("Feishu egress diagnostics isolate concurrent queue UUIDs and retain earlier snapshots after late settlement", async () => {
  const firstId = "85352e95-da85-4e52-8576-bbe8519bc52c";
  const secondId = "85352e95-da85-4e52-8576-bbe8519bc52d";
  const first = createFeishuEgressDiagnostic(firstId);
  const second = createFeishuEgressDiagnostic(secondId);
  const late = Promise.withResolvers();
  const firstEntered = Promise.withResolvers();
  const http = observeFeishuEgressHttp({
    post() { throw new Error("Unexpected token POST"); },
    request({ data }) {
      if (data.uuid === firstId) {
        firstEntered.resolve();
        return late.promise;
      }
      assert.equal(data.uuid, secondId);
      return Promise.resolve({ code: 902, data: {} });
    },
  });
  const send = (uuid) => http.request({
    method: "POST",
    url: "https://open.feishu.cn/open-apis/im/v1/messages",
    data: { uuid },
  });
  const pending = first.run(async () => {
    await Promise.resolve();
    return send(firstId);
  });
  await firstEntered.promise;
  const secondResult = second.run(() => send(secondId));
  await secondResult;
  const prior = first.snapshot();
  const serializedPrior = JSON.stringify(prior);
  assert.equal(prior.queueId, firstId);
  assert.equal(prior.stages.at(-1).outcome, "entered");
  assert.equal(prior.stages.at(-1).apiCode, undefined);
  const secondSnapshot = second.snapshot();
  assert.equal(secondSnapshot.queueId, secondId);
  assert.equal(secondSnapshot.stages.at(-1).apiCode, 902);
  late.resolve({ code: 901, data: { message_id: "FAKE_LATE_RECEIPT" } });
  await pending;
  assert.equal(first.snapshot().stages.at(-1).apiCode, 901);
  assert.equal(first.snapshot().stages.at(-1).receiptPresent, true);
  assert.equal(JSON.stringify(prior), serializedPrior);
  assert.deepEqual(second.snapshot(), secondSnapshot);
});

test("Feishu text egress fences late token completion and preserves already-entered receipts", async (t) => {
  for (const scenario of [
    "normal",
    "deadline",
    "entered",
    "entered_close",
    "rebind",
    "close",
    "concurrent",
  ]) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t, { git: false });
      const queueId = "85352e95-da85-4e52-8576-bbe8519bc530";
      const otherId = "85352e95-da85-4e52-8576-bbe8519bc531";
      const token = Promise.withResolvers();
      const tokenEntered = Promise.withResolvers();
      const postEntered = Promise.withResolvers();
      const receipt = Promise.withResolvers();
      const posts = [];
      let tokenSignal;
      let tokens = 0;
      const tokenResult = {
        code: 0,
        tenant_access_token: "synthetic",
        expire: 7200,
      };
      const http = {
        post(_url, _data, config) {
          if (++tokens > 1) return Promise.resolve(tokenResult);
          tokenSignal = config?.signal;
          tokenEntered.resolve();
          return token.promise;
        },
        request(config) {
          posts.push(config.data.uuid);
          postEntered.resolve();
          return config.data.uuid === queueId &&
            ["entered", "entered_close"].includes(scenario)
            ? receipt.promise
            : Promise.resolve({ code: 0, data: { message_id: "synthetic" } });
        },
      };
      const connection = new FeishuConnection({
        appId: `lifecycle_${scenario}`,
        appSecret: "synthetic",
        sdk: {
          ...feishuSdk,
          defaultHttpInstance: http,
          Client: class extends feishuSdk.Client {
            constructor(options) {
              super({ ...options, httpInstance: options.httpInstance ?? http });
            }
          },
        },
      });
      f.runtime.connections.set("p1", connection);
      await f.store.transact((s) =>
        s.messages.push({
          id: queueId,
          projectId: "p1",
          direction: "outbound",
          kind: "message",
          purpose: "progress",
          text: "synthetic",
          status: "queued",
          urgency: "normal",
          createdAt: f.runtime.clock(),
        }),
      );
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const flush = f.runtime.flushMessagesNow();
      await tokenEntered.promise;
      if (["normal", "entered", "entered_close"].includes(scenario))
        token.resolve(tokenResult);
      if (["entered", "entered_close"].includes(scenario))
        await postEntered.promise;
      if (scenario === "concurrent")
        assert.deepEqual(
          await connection.sendText({
            receiveId: "synthetic",
            uuid: otherId,
            text: "synthetic",
          }),
          { messageId: "synthetic" },
        );
      if (["deadline", "entered", "concurrent"].includes(scenario)) {
        // Drive the outer timer first. A receipt that wins the original
        // race after HTTP entry still belongs to that attempt.
        t.mock.timers.tick(20000);
        await flush;
      }
      if (scenario === "rebind") {
        // Simulate a committed change during the send, not a rebind waiting
        // behind it in Runtime.serial.
        await f.store.transact((s) => {
          s.projects[0].bindingRevision =
            (s.projects[0].bindingRevision ?? 0) + 1;
        });
        f.runtime.connections.set("p1", {
          sendText() {
            throw Error("wrong connection");
          },
        });
      }
      if (["close", "entered_close"].includes(scenario))
        await connection.close();
      token.resolve(tokenResult);
      receipt.resolve({ code: 0, data: { message_id: "synthetic-late" } });
      await flush;
      await new Promise(setImmediate);
      await f.runtime.flushMessagesNow();
      assert.deepEqual(
        posts,
        ["normal", "entered", "entered_close"].includes(scenario)
          ? [queueId]
          : scenario === "concurrent"
            ? [otherId]
            : [],
      );
      const row = f.store.snapshot().messages.find((m) => m.id === queueId);
      assert.equal(
        row.status,
        ["normal", "entered_close"].includes(scenario) ? "sent" : "uncertain",
      );
      assert.equal(
        row.externalId,
        scenario === "normal"
          ? "synthetic"
          : scenario === "entered_close"
            ? "synthetic-late"
            : undefined,
      );
      assert.equal(tokenSignal?.aborted, scenario !== "normal");
    });
  }
});

test("onboarding invitation rechecks the original proof after waiting for its token", async (t) => {
  for (const change of [
    "none",
    "expiry",
    "cancel",
    "revision",
    "url",
    "clock_close",
  ]) {
    await t.test(change, async (t) => {
      const f = await fixture(t, { git: false });
      const entered = Promise.withResolvers();
      const token = Promise.withResolvers();
      let posts = 0;
      const http = {
        post() {
          entered.resolve();
          return token.promise;
        },
        request() {
          posts++;
          return Promise.resolve({
            code: 0,
            data: { message_id: "synthetic" },
          });
        },
      };
      const connection = new FeishuConnection({
        appId: `invitation_recheck_${change}`,
        appSecret: "synthetic",
        sdk: { ...feishuSdk, defaultHttpInstance: http },
      });
      f.runtime.connections.set("p1", connection);
      await f.store.transact((s) => {
        const p = s.projects[0];
        (s.onboardings ??= []).push({
          id: "test-invite",
          name: "synthetic",
          sourceProjectId: p.id,
          sourceAppId: p.appId,
          sourceOwnerId: p.ownerId,
          status: "authorizing",
          registrationStatus: "not_started",
          authorizationRevision: 1,
          url: "https://open.feishu.cn/synthetic",
          authorizationExpiresAt: f.runtime.clock() + 1000,
        });
      });
      const sending = f.runtime.sendOnboardingInvitation("test-invite", 1);
      await entered.promise;
      if (change === "expiry") f.advance(1100);
      if (change === "cancel")
        await f.store.transact((s) => {
          s.onboardings[0].cancelRequested = true;
        });
      if (change === "revision")
        await f.store.transact((s) => {
          s.onboardings[0].authorizationRevision = 2;
        });
      if (change === "url")
        await f.store.transact((s) => {
          s.onboardings[0].url += "-replacement";
        });
      if (change === "clock_close") {
        const clock = f.runtime.clock;
        f.runtime.clock = () => {
          f.runtime.clock = clock;
          void connection.close();
          return clock();
        };
      }
      token.resolve({
        code: 0,
        tenant_access_token: "synthetic",
        expire: 7200,
      });
      const result = await sending;
      assert.equal(posts, change === "none" ? 1 : 0);
      assert.equal(result.status, change === "none" ? "sent" : "uncertain");
      assert.equal(
        result.externalId,
        change === "none" ? "synthetic" : undefined,
      );
    });
  }
});

test("project reporting budget persists independently and invalid overrides roll back", async (t) => {
  const f = await fixture(t);
  const result = await f.runtime.agentAction("p1", {
    action: "policy",
    reportMinutes: 60,
    progressDailyBudget: 24,
  });
  assert.equal(result.progressDailyBudget, 24);
  assert.equal(result.policy.checkMs, 3600000);
  assert.equal(result.policy.reportMs, 3600000);
  assert.equal(f.store.snapshot().projects[0].progressDailyBudget, 24);
  assert.match(f.store.snapshot().messages.at(-1).text, /24/);
  assert.equal(f.sent.length, 0);
  for (const value of [0, 97, 1.5, true, "24"])
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "policy",
        progressDailyBudget: value,
      }),
    );
  assert.equal(f.runtime.project("p1").progressDailyBudget, 24);
  await f.runtime.agentAction("p1", {
    action: "policy",
    progressDailyBudget: null,
  });
  assert.equal(f.runtime.project("p1").progressDailyBudget, undefined);
});
test("a completed business tick schedules retrospective work without awaiting it", async (t) => {
  let scheduled = 0;
  let closed = 0;
  let release;
  const neverDuringTick = new Promise((resolve) => {
    release = resolve;
  });
  const dailyRetrospective = {
    schedule() {
      scheduled += 1;
      return neverDuringTick;
    },
    async close() {
      closed += 1;
      release();
    },
  };
  const f = await fixture(t, { git: false, dailyRetrospective });
  try {
    await f.runtime.tick();
    assert.equal(scheduled, 1);
  } finally {
    await f.runtime.close();
  }
  assert.equal(closed, 1);
});

test("periodic checks explicitly require a report only when the report interval is due", async (t) => {
  const f = await fixture(t),
    now = f.runtime.clock();
  await f.store.transact((s) =>
    Object.assign(s.projects[0], {
      nextCheckAt: now,
      lastContactAt: now - 3600000,
      policy: { checkMs: 3600000, reportMs: 3600000, remindMs: 86400000 },
    }),
  );
  await f.runtime.tick();
  assert.match(f.prompts.at(-1).text, /本轮已到配置的汇报时间/);
  assert.match(f.prompts.at(-1).text, /"reportDue":true/);
  await f.store.transact((s) =>
    Object.assign(s.projects[0], { nextCheckAt: now, lastContactAt: now }),
  );
  await f.runtime.tick();
  assert.match(f.prompts.at(-1).text, /尚未到汇报时间/);
  assert.match(f.prompts.at(-1).text, /"reportDue":false/);
});
const reportInterval = 30 * 60000;
const scheduledFollowUps = (store) =>
  store.snapshot().deliveries.filter((delivery) => delivery.kind === "followup");

async function reopenReportRuntime(t, f) {
  await f.runtime.close();
  const store = new Store(f.store.file);
  await store.load();
  const runtime = new Runtime({ ...f.runtime, store });
  t.after(() => runtime.close());
  await runtime.recover();
  return { store, runtime };
}

test("ordinary owner replies and status alerts do not move the fixed 30-minute reporting cadence", async (t) => {
  const f = await nativeFaultFixture(t);
  const now = f.runtime.clock();
  await f.runtime.agentAction("p1", {
    action: "policy",
    checkMinutes: 120,
    reportMinutes: 30,
    remindMinutes: 180,
  });
  f.advance(5000);
  await f.runtime.syncNative();
  assert.equal(f.store.snapshot().messages.at(-1).kind, "native-alert");
  assert.equal(f.store.snapshot().messages.at(-1).status, "sent");
  assert.equal(f.runtime.project("p1").nextReportAt, now + reportInterval);
  const m = await f.runtime.agentAction("p1", {
    action: "send",
    replyTo: f.origin.id,
    text: "ordinary reply",
  });
  assert.equal(m.status, "sent");
  assert.equal(f.runtime.project("p1").nextReportAt, now + reportInterval);
  f.advance(reportInterval);
  await f.runtime.tick();
  assert.match(f.prompts.at(-1).text, /"reportDue":true/);
  assert.match(f.prompts.at(-1).text, /"remindMs":10800000/);
  assert.equal(f.runtime.project("p1").nextCheckAt, now + 7200000);
  assert.equal(f.runtime.project("p1").nextReportAt, now + 2 * reportInterval);
  assert.equal(f.sent.length, 2);
});

test("explicit report deadlines remain due behind unresolved business deliveries", async (t) => {
  for (const status of ["queued", "sending", "uncertain", "blocked"]) {
    await t.test(status, async (t) => {
      const f = await fixture(t, { git: false });
      const { nextReportAt } = await f.runtime.agentAction("p1", {
        action: "policy", reportMinutes: 30, checkMinutes: 30,
      });
      f.advance(reportInterval);
      // A not-ready project also prevents the queued control from being sent.
      if (status === "queued") f.runtime.unreadyProjects.add("p1");
      await f.store.transact((s) => s.deliveries.push({
        id: "business", projectId: "p1", kind: "message", status, text: "original",
      }));
      const before = f.prompts.length;
      await Promise.all([f.runtime.tick(), f.runtime.tick()]);
      assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt);
      assert.equal(f.runtime.project("p1").nextCheckAt, nextReportAt + reportInterval);
      assert.equal(scheduledFollowUps(f.store).length, 0);
      assert.equal(f.prompts.length, before);
      assert.equal(f.store.snapshot().deliveries.find((d) => d.id === "business").status, status);
      await f.store.transact((s) => {
        s.deliveries.find((d) => d.id === "business").status = "acknowledged";
      });
      f.runtime.unreadyProjects.delete("p1");
      await f.runtime.tick();
      assert.equal(f.prompts.length, before + 1);
      assert.match(f.prompts.at(-1).text, /"reportDue":true/);
      assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt + reportInterval);
    });
  }
});

test("old uncertain or blocked check follow-ups do not suppress an explicit report wakeup", async (t) => {
  const f = await fixture(t, { git: false });
  const { nextReportAt } = await f.runtime.agentAction("p1", {
    action: "policy", reportMinutes: 30, checkMinutes: 120,
  });
  const old = ["uncertain", "blocked"].map((status) => ({
    id: status, projectId: "p1", kind: "followup", status, text: "old wakeup",
  }));
  await f.store.transact((s) => s.deliveries.push(...old));
  const before = f.prompts.length;
  f.advance(reportInterval);
  await Promise.all([f.runtime.tick(), f.runtime.tick()]);
  assert.deepEqual(scheduledFollowUps(f.store).slice(0, 2), old);
  assert.equal(f.prompts.length, before + 1);
  assert.match(f.prompts.at(-1).text, /"reportDue":true/);
  assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt + reportInterval);
  assert.equal(f.sent.length, 0);
});

test("one queued report wakeup survives restart and snooze, coalescing missed slots", async (t) => {
  const f = await fixture(t, { git: false });
  const { nextReportAt } = await f.runtime.agentAction("p1", {
    action: "policy", reportMinutes: 30, checkMinutes: 120, remindMinutes: 180,
  });
  f.runtime.unreadyProjects.add("p1");
  const before = f.prompts.length;
  f.advance(reportInterval);
  await Promise.all([f.runtime.tick(), f.runtime.tick()]);
  const [queued] = scheduledFollowUps(f.store);
  assert.equal(queued.status, "queued");
  assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt);
  assert.equal(f.prompts.length, before);
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 65 });
  const { store, runtime } = await reopenReportRuntime(t, f);
  f.advance(2 * reportInterval + 5000);
  await runtime.tick();
  await runtime.flush();
  assert.equal(f.prompts.length, before);
  assert.equal(runtime.project("p1").nextReportAt, nextReportAt);
  assert.deepEqual(scheduledFollowUps(store), [queued]);
  f.advance(5 * 60000);
  await Promise.all([runtime.tick(), runtime.tick()]);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.prompts.at(-1).p.terminalHandle, "term1");
  assert.equal(scheduledFollowUps(store)[0].id, queued.id);
  assert.equal(runtime.project("p1").nextReportAt, nextReportAt + 3 * reportInterval);
  assert.equal(runtime.project("p1").policy.remindMs, 180 * 60000);
  assert.equal(f.sent.length, 0);
});

test("an unresolved report wakeup does not replay or accumulate after restart", async (t) => {
  const f = await fixture(t, { git: false });
  const { nextReportAt } = await f.runtime.agentAction("p1", {
    action: "policy", reportMinutes: 30,
  });
  let attempts = 0;
  f.runtime.orca.send = async () => {
    attempts++;
    throw new Error("provider acceptance unknown");
  };
  f.advance(reportInterval);
  await f.runtime.tick();
  const [attempted] = scheduledFollowUps(f.store);
  assert.equal(attempted.status, "uncertain");
  assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt);
  const { store, runtime } = await reopenReportRuntime(t, f);
  f.advance(4 * reportInterval);
  await Promise.all([runtime.tick(), runtime.tick()]);
  assert.deepEqual(scheduledFollowUps(store), [attempted]);
  assert.equal(runtime.project("p1").nextReportAt, nextReportAt);
  assert.equal(attempts, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(reportNotices(store)[0].status, "sent");
});
const reportNotices = (store) =>
  store
    .snapshot()
    .messages.filter((message) => message.kind === "report-fault-notice");

async function failReportWake(f, status = "uncertain") {
  await f.runtime.agentAction("p1", { action: "policy", reportMinutes: 30 });
  f.runtime.orca.send = async () =>
    status === "blocked"
      ? { status, error: "synthetic private error" }
      : Promise.reject(new Error("synthetic private error"));
  f.advance(reportInterval);
  await f.runtime.tick();
  return scheduledFollowUps(f.store).at(-1);
}

test("report fault and operational notice commit together, with an offline metadata-only status", async (t) => {
  const f = await fixture(t, { git: false });
  const commits = [];
  const unsubscribe = f.store.subscribeCommitted(() => {
    const state = f.store.snapshot();
    const wake = state.deliveries.find(
      (d) => d.kind === "followup" && d.status === "blocked",
    );
    if (wake)
      commits.push({
        wake,
        notices: state.messages.filter((m) => m.kind === "report-fault-notice"),
      });
  });
  t.after(unsubscribe);
  const wake = await failReportWake(f, "blocked");
  assert.equal(commits[0].wake.reportFault.wakeId, wake.id);
  assert.equal(commits[0].notices.length, 1);
  assert.equal(commits[0].notices[0].status, "queued");
  const [notice] = reportNotices(f.store);
  assert.equal(notice.status, "sent");
  assert.equal(notice.externalId, "om-1");
  assert.equal(f.sent[0].receiveId, "ou_owner");
  const { store } = await reopenReportRuntime(t, f);
  const projected = panelSnapshot(store.snapshot()).projects[0].reportFault;
  assert.equal(projected.wakeId, wake.id);
  assert.equal(projected.noticeStatus, "sent");
  assert.equal(projected.status, "blocked");
  assert.doesNotMatch(
    JSON.stringify(projected),
    /synthetic private error|text|body/,
  );
});

test("uncertain notice attempts stay uncertain and their original wake is not replayed", async (t) => {
  const f = await fixture(t, { git: false });
  let attempts = 0;
  const connection = f.runtime.connections.get("p1");
  connection.sendText = async () => {
    attempts++;
    throw new Error("synthetic timeout");
  };
  const wake = await failReportWake(f);
  const [notice] = reportNotices(f.store);
  assert.equal(notice.status, "uncertain");
  const { store, runtime } = await reopenReportRuntime(t, f);
  runtime.connections.set("p1", connection);
  f.advance(reportInterval * 3);
  await Promise.all([runtime.tick(), runtime.tick()]);
  assert.deepEqual(reportNotices(store), [notice]);
  assert.deepEqual(scheduledFollowUps(store), [wake]);
  assert.equal(attempts, 1);
  assert.equal(
    panelSnapshot(store.snapshot()).projects[0].reportFault.noticeStatus,
    "uncertain",
  );
});

test("legacy marked wakes project on restart without inventing original app authority", async (t) => {
  const f = await fixture(t, { git: false });
  const now = f.runtime.clock();
  await f.store.transact((state) => {
    const project = state.projects[0];
    project.nextReportAt = now;
    state.deliveries.push({
      id: "legacy-wake",
      projectId: project.id,
      kind: "followup",
      status: "uncertain",
      reportDueAt: now,
      reportBindingRevision: project.bindingRevision ?? 0,
      reportOwnerId: project.ownerId,
      target: f.runtime.pinTarget(project),
      text: "old private input",
    });
  });
  const { store } = await reopenReportRuntime(t, f);
  const { reportFault } = panelSnapshot(store.snapshot()).projects[0];
  assert.equal(reportFault.wakeId, "legacy-wake");
  assert.equal(reportFault.noticeStatus, "unavailable");
  assert.equal(reportFault.acknowledgement.appId, null);
  assert.equal(reportNotices(store).length, 0);
});

test("a report notice without a Feishu receipt stays uncertain", async (t) => {
  const f = await fixture(t, { git: false });
  f.runtime.connections.get("p1").sendText = async () => ({});
  await failReportWake(f);
  assert.equal(reportNotices(f.store)[0].status, "uncertain");
  assert.equal(
    panelSnapshot(f.store.snapshot()).projects[0].reportFault.noticeStatus,
    "uncertain",
  );
});

test("exact report fault acknowledgement preserves unknown evidence and allows only a newer cadence slot", async (t) => {
  const f = await fixture(t, { git: false });
  const wake = await failReportWake(f);
  const fault = panelSnapshot(f.store.snapshot()).projects[0].reportFault;
  const input = {
    id: wake.id,
    projectId: "p1",
    reportFault: fault.acknowledgement,
  };
  await assert.rejects(f.runtime.acknowledgeDelivery({ id: wake.id }));
  await assert.rejects(
    f.runtime.acknowledgeDelivery({ ...input, projectId: "other" }),
  );
  await assert.rejects(
    f.runtime.acknowledgeDelivery({
      ...input,
      reportFault: { ...input.reportFault, dueAt: wake.reportDueAt + 1 },
    }),
  );
  await assert.rejects(
    f.runtime.acknowledgeDelivery({
      ...input,
      reportFault: {
        ...input.reportFault,
        target: {
          ...input.reportFault.target,
          terminalHandle: "wrong-target",
        },
      },
    }),
  );
  await f.runtime.acknowledgeDelivery(input);
  const [acknowledged] = scheduledFollowUps(f.store);
  assert.equal(acknowledged.status, "uncertain");
  assert.equal(acknowledged.reportDueAt, wake.reportDueAt);
  assert.equal(f.runtime.project("p1").nextReportAt, wake.reportDueAt);
  await assert.rejects(
    f.store.transact((state) => {
      state.deliveries.find((d) => d.id === wake.id).error =
        "rewritten evidence";
    }),
    /Original report fault evidence changed/,
  );
  await f.runtime.tick();
  assert.equal(scheduledFollowUps(f.store).length, 1);
  f.advance(reportInterval * 3 + 1000);
  await Promise.all([f.runtime.tick(), f.runtime.tick()]);
  const [original, next] = scheduledFollowUps(f.store);
  assert.deepEqual(original, acknowledged);
  assert.equal(next.reportDueAt, wake.reportDueAt + reportInterval * 3);
  assert.equal(next.status, "uncertain");
  assert.equal(scheduledFollowUps(f.store).length, 2);
  await assert.rejects(f.runtime.acknowledgeDelivery(input));
  assert.equal(
    panelSnapshot(f.store.snapshot()).projects[0].reportFault.wakeId,
    next.id,
  );
});

test("acknowledging a fault leaves its notice untouched until the queue retires it offline", async (t) => {
  const f = await fixture(t, { git: false });
  f.runtime.connections.delete("p1");
  const wake = await failReportWake(f);
  const [queued] = reportNotices(f.store);
  assert.equal(queued.status, "queued");
  const { reportFault } = panelSnapshot(f.store.snapshot()).projects[0];
  await f.runtime.acknowledgeDelivery({
    id: wake.id, projectId: "p1", reportFault: reportFault.acknowledgement,
  });
  assert.deepEqual(reportNotices(f.store), [queued]);
  await f.runtime.flush();
  assert.equal(reportNotices(f.store)[0].status, "cancelled");
  assert.equal(panelSnapshot(f.store.snapshot()).panel.counts.queuedItems, 0);
  assert.equal(scheduledFollowUps(f.store)[0].status, "uncertain");
  assert.equal(f.sent.length, 0);
});

test("queued report notices recheck revocation, binding ABA and replacement target after the send claim", async (t) => {
  for (const change of [
    (project) => {
      project.status = "paused";
    },
    (project) => {
      project.bindingRevision = (project.bindingRevision ?? 0) + 2;
    },
    (project) => {
      project.terminalHandle = "replacement";
    },
  ]) {
    await t.test("original target no longer current", async (t) => {
      const f = await fixture(t, { git: false });
      f.runtime.connections.delete("p1");
      await failReportWake(f);
      const { reportFault } = panelSnapshot(f.store.snapshot()).projects[0];
      assert.equal(reportNotices(f.store)[0]?.status, "queued");
      const original = f.runtime.change.bind(f.runtime);
      let revoked = false;
      f.runtime.change = async (fn) => {
        const result = await original(fn);
        if (!revoked && reportNotices(f.store)[0].status === "sending") {
          revoked = true;
          await f.store.transact((draft) => change(draft.projects[0]));
        }
        return result;
      };
      f.runtime.connections.set("p1", f.runtime.connectionFactory());
      await f.runtime.flush();
      assert.equal(f.sent.length, 0);
      assert.equal(reportNotices(f.store)[0].status, "cancelled");
      await assert.rejects(
        f.runtime.acknowledgeDelivery({
          projectId: "p1",
          id: reportFault.wakeId,
          reportFault: reportFault.acknowledgement,
        }),
      );
    });
  }
});

test("report notice final clock reentry cannot send after Runtime close", async (t) => {
  const f = await fixture(t, { git: false });
  await f.store.transact((s) => {
    s.settings = {
      timezone: "UTC",
      dndUntil: f.runtime.clock() + 2 * reportInterval,
    };
  });
  const wake = await failReportWake(f);
  assert.equal(reportNotices(f.store)[0].status, "queued");
  await f.store.transact((s) => {
    delete s.settings.dndUntil;
  });

  const connection = f.runtime.connections.get("p1");
  const sendText = connection.sendText;
  const clock = f.runtime.clock;
  let armed = false;
  let close;
  Object.defineProperty(connection, "sendText", {
    get() {
      armed = true; // The notice has durably claimed sending.
      return sendText;
    },
  });
  f.runtime.clock = () => {
    if (armed && !close) close = f.runtime.close();
    return clock();
  };
  await f.runtime.flush();
  assert.ok(close);
  await close;
  assert.equal(f.sent.length, 0);
  assert.equal(reportNotices(f.store)[0].status, "cancelled");
  assert.equal(reportNotices(f.store)[0].externalId, undefined);
  assert.deepEqual(scheduledFollowUps(f.store), [wake]);
});

test("a rejected wake-fault transaction rolls back both fault and notice, then restart projects it", async (t) => {
  const f = await fixture(t, { git: false });
  const change = f.runtime.change.bind(f.runtime);
  let rejected = false;
  f.runtime.change = (fn) =>
    change((s) => {
      const result = fn(s);
      if (s.deliveries.some((d) => d.reportFault)) {
        rejected = true;
        throw new Error("synthetic transaction refusal");
      }
      return result;
    });
  await assert.rejects(failReportWake(f), /synthetic transaction refusal/);
  assert.equal(rejected, true);
  assert.equal(scheduledFollowUps(f.store)[0].status, "sending");
  assert.equal(reportNotices(f.store).length, 0);
  const { store } = await reopenReportRuntime(t, f);
  assert.equal(scheduledFollowUps(store)[0].status, "uncertain");
  assert.equal(reportNotices(store).length, 1);
  assert.equal(
    panelSnapshot(store.snapshot()).projects[0].reportFault.status,
    "uncertain",
  );
});

test("a queued report wakeup from an old binding never submits to the replacement owner", async (t) => {
  const f = await fixture(t, { git: false });
  const { nextReportAt } = await f.runtime.agentAction("p1", {
    action: "policy", reportMinutes: 30,
  });
  f.runtime.unreadyProjects.add("p1");
  f.advance(reportInterval);
  await f.runtime.tick();
  const [old] = scheduledFollowUps(f.store);
  const before = f.prompts.length;
  await f.store.transact((s) => {
    const p = s.projects[0];
    p.terminalHandle = "replacement-owner";
    p.bindingRevision = (p.bindingRevision ?? 0) + 1;
  });
  f.runtime.unreadyProjects.delete("p1");
  await f.runtime.flush();
  assert.equal(f.prompts.length, before);
  assert.equal(scheduledFollowUps(f.store)[0].status, "cancelled");
  assert.equal(f.runtime.project("p1").nextReportAt, nextReportAt);
  await f.runtime.tick();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.prompts.at(-1).p.terminalHandle, "replacement-owner");
  assert.notEqual(scheduledFollowUps(f.store)[1].id, old.id);
});

test("changing an existing report policy reschedules its deadline while legacy projects stay implicit", async (t) => {
  const f = await fixture(t),
    now = f.runtime.clock();
  const legacy = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "routine",
  });
  assert.equal(legacy.nextReportAt, undefined);
  await f.runtime.agentAction("p1", { action: "policy", reportMinutes: 60 });
  const weekly = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "standard",
  });
  assert.equal(weekly.nextReportAt, now + 8 * 3600000);
  const routine = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "routine",
  });
  assert.equal(routine.nextReportAt, now + 168 * 3600000);
});
test("cancel-unsent retires only exact never-attempted project progress and is atomic", async (t) => {
  const f = await fixture(t);
  const row = (id, patch = {}) => ({
    id,
    projectId: "p1",
    direction: "outbound",
    purpose: "progress",
    kind: "message",
    status: "queued",
    createdAt: f.runtime.clock(),
    text: "old report",
    ...patch,
  });
  await f.store.transact((s) =>
    s.messages.push(
      row("a"),
      row("b", { kind: "document" }),
      row("foreign", { projectId: "p2" }),
      row("attempted", { attemptedAt: f.runtime.clock() }),
      row("uncertain", { status: "uncertain" }),
      row("reply", { purpose: "reply" }),
    ),
  );
  for (const invalid of [
    "foreign",
    "attempted",
    "uncertain",
    "reply",
    "missing",
  ]) {
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "cancel-unsent",
        messageIds: ["a", invalid],
      }),
    );
    assert.equal(
      f.store.snapshot().messages.find((m) => m.id === "a").status,
      "queued",
    );
  }
  for (const messageIds of [[], ["a", "a"], "a"])
    await assert.rejects(
      f.runtime.agentAction("p1", { action: "cancel-unsent", messageIds }),
    );
  const result = await f.runtime.agentAction("p1", {
    action: "cancel-unsent",
    messageIds: ["a", "b"],
  });
  assert.equal(result.cancelled, 2);
  assert.ok(
    f.store
      .snapshot()
      .messages.filter((m) => ["a", "b"].includes(m.id))
      .every(
        (m) => m.status === "cancelled" && m.cancelledAt === f.runtime.clock(),
      ),
  );
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === "uncertain").status,
    "uncertain",
  );
  assert.equal(f.sent.length, 0);
});

test("plain folder binding survives restart with private credentials and no Git initialization", async (t) => {
  const f = await fixture(t, { git: false });
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
  assert.equal(f.prompts.length, 1);
  const folder = join(f.dir, ".cingcing");
  const file = join(folder, "connection.json");
  const initial = JSON.parse(await readFile(file, "utf8"));
  assert.match(initial.token, /^[a-f0-9]{64}$/);
  await chmod(folder, 0o755);
  await chmod(file, 0o644);
  const restarted = new Runtime({
    store: f.store,
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    cliPath: f.runtime.cliPath,
  });
  restarted.endpoint = "http://127.0.0.1:54321";
  await restarted.start();
  assert.equal(restarted.project("p1").connectionStatus, "connected");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    ...initial,
    endpoint: restarted.endpoint,
  });
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(stat(join(f.dir, ".git")), { code: "ENOENT" });
});

test("folder credentials are ignored if Git is initialized after binding", async (t) => {
  const f = await fixture(t, { git: false });
  await stat(join(f.dir, ".cingcing", "connection.json"));
  execFileSync("git", ["init", "--quiet", f.dir]);
  assert.equal(
    execFileSync("git", ["check-ignore", ".cingcing/connection.json"], {
      cwd: f.dir,
    })
      .toString()
      .trim(),
    ".cingcing/connection.json",
  );
});

test("Git excludes credentials in root, nested, and linked workspaces", async (t) => {
  const f = await fixture(t);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: f.dir },
  );
  const linked = join(f.dir, "linked");
  execFileSync("git", ["worktree", "add", "--quiet", "--detach", linked], {
    cwd: f.dir,
  });
  const nested = join(f.dir, "nested");
  await mkdir(nested);
  for (const workspacePath of [f.dir, nested, linked]) {
    await f.runtime.writeConnection({
      ...f.runtime.project("p1"),
      workspacePath,
    });
    // The repository exclusion must protect tokens independently of local ignores.
    await rm(join(workspacePath, ".cingcing", ".gitignore"), { force: true });
    assert.equal(
      execFileSync("git", ["check-ignore", ".cingcing/connection.json"], {
        cwd: workspacePath,
      })
        .toString()
        .trim(),
      ".cingcing/connection.json",
    );
  }
});

test("Git-index-tracked credentials are refused without replacing placeholders", async (t) => {
  for (const layout of ["root", "nested", "linked", "linked-nested"]) {
    for (const committed of [false, true]) {
      await t.test(
        `${layout}: ${committed ? "committed" : "staged addition"}`,
        async (t) => {
          const dir = await mkdtemp(join(tmpdir(), "cingcing-tracked-"));
          t.after(() => rm(dir, { recursive: true, force: true }));
          const repo = join(dir, "repo");
          execFileSync("git", ["init", "--quiet", repo]);
          const commit = (cwd) =>
            execFileSync(
              "git",
              [
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "placeholder",
              ],
              { cwd },
            );
          let root = repo;
          if (layout.startsWith("linked")) {
            commit(repo);
            root = join(dir, "linked");
            execFileSync(
              "git",
              ["worktree", "add", "--quiet", "--detach", root],
              { cwd: repo },
            );
          }
          // Git pathspec metacharacters and shell syntax must remain literal data.
          const workspacePath = layout.includes("nested")
            ? join(root, "nested [literal]* $(echo unsafe)\nfolder")
            : root;
          const folder = join(workspacePath, ".cingcing");
          await mkdir(folder, { recursive: true });
          const file = join(folder, "connection.json");
          const placeholder = '{"placeholder":true}\n';
          await writeFile(file, placeholder);
          execFileSync("git", ["add", "--", ".cingcing/connection.json"], {
            cwd: workspacePath,
          });
          if (committed) commit(workspacePath);
          const runtime = new Runtime({});
          runtime.endpoint = "http://127.0.0.1:12345";
          runtime.tokens.set("tracked", "fake-token-must-never-be-written");
          await assert.rejects(
            runtime.writeConnection({ id: "tracked", workspacePath }),
            /Git/,
          );
          assert.equal(await readFile(file, "utf8"), placeholder);
          assert.equal(
            execFileSync("git", ["show", ":./.cingcing/connection.json"], {
              cwd: workspacePath,
            }).toString(),
            placeholder,
          );
        },
      );
    }
  }
});

test("an unreadable Git index blocks credentials instead of treating them as untracked", async (t) => {
  const f = await fixture(t);
  const file = join(f.dir, ".cingcing", "connection.json");
  const placeholder = '{"placeholder":true}\n';
  await writeFile(file, placeholder);
  await writeFile(join(f.dir, ".git", "index"), "invalid index\n");
  f.runtime.tokens.set("p1", "fake-token-must-never-be-written");
  await assert.rejects(
    f.runtime.writeConnection(f.runtime.project("p1")),
    /Git/,
  );
  assert.equal(await readFile(file, "utf8"), placeholder);
});

test("Git environment overrides cannot redirect credential protection away from the workspace", async (t) => {
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toUpperCase().startsWith("GIT_"),
    ),
  );
  const runtimeUrl = new URL("../src/runtime.mjs", import.meta.url).href;
  for (const layout of ["root", "nested", "linked", "linked-nested", "plain"]) {
    await t.test(layout, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "cingcing-git-env-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const repo = join(dir, "repo");
      const decoy = join(dir, "decoy");
      const git = (args, cwd = repo) =>
        execFileSync("git", args, { cwd, env: gitEnv });
      execFileSync("git", ["init", "--quiet", repo], { env: gitEnv });
      execFileSync("git", ["init", "--quiet", decoy], { env: gitEnv });
      const decoyExclude = join(decoy, ".git", "info", "exclude");
      const originalDecoyExclude = await readFile(decoyExclude, "utf8");
      let root = repo;
      if (layout.startsWith("linked")) {
        git([
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          "initial",
        ]);
        root = join(dir, "linked");
        git(["worktree", "add", "--quiet", "--detach", root]);
      }
      const workspacePath =
        layout === "plain"
          ? join(dir, "plain")
          : layout.includes("nested")
            ? join(root, "nested")
            : root;
      await mkdir(join(workspacePath, ".cingcing"), { recursive: true });
      const file = join(workspacePath, ".cingcing", "connection.json");
      const placeholder = '{"placeholder":true}\n';
      await writeFile(file, placeholder);
      if (layout !== "plain")
        git(["add", "--", ".cingcing/connection.json"], workspacePath);
      const overrides = [
        ["empty index", { GIT_INDEX_FILE: join(dir, "empty-index") }],
        [
          "other repository",
          { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy },
        ],
        [
          "config entries",
          {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "core.worktree",
            GIT_CONFIG_VALUE_0: decoy,
          },
        ],
        [
          "config parameters",
          { GIT_CONFIG_PARAMETERS: `'core.worktree'='${decoy}'` },
        ],
        ["discovery ceiling", { GIT_CEILING_DIRECTORIES: root }],
        ["common directory", { GIT_COMMON_DIR: join(decoy, ".git") }],
      ];
      const run = (env, tracked) =>
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
        import assert from "node:assert/strict";
        import { Runtime } from ${JSON.stringify(runtimeUrl)};
        const before = { ...process.env };
        const runtime = new Runtime({});
        runtime.endpoint = "http://127.0.0.1:12345";
        runtime.tokens.set("env-test", "fake-token-for-env-regression");
        const write = () => runtime.writeConnection({ id: "env-test", workspacePath: process.cwd() });
        ${tracked ? "await assert.rejects(write(), /Git/);" : "await write();"}
        assert.deepEqual({ ...process.env }, before);
      `,
          ],
          { cwd: workspacePath, env: { ...gitEnv, ...env } },
        );
      if (layout !== "plain") {
        for (const [name, env] of overrides)
          await t.test(`tracked: ${name}`, async () => {
            await writeFile(file, placeholder);
            await writeFile(decoyExclude, originalDecoyExclude);
            run(env, true);
            assert.equal(await readFile(file, "utf8"), placeholder);
          });
        await writeFile(file, placeholder);
        git(
          ["rm", "--cached", "--", ".cingcing/connection.json"],
          workspacePath,
        );
      }
      for (const [name, env] of overrides)
        await t.test(`untracked: ${name}`, async () => {
          await writeFile(file, placeholder);
          await writeFile(decoyExclude, originalDecoyExclude);
          run(env, false);
          assert.equal(
            JSON.parse(await readFile(file, "utf8")).token,
            "fake-token-for-env-regression",
          );
          assert.equal(
            await readFile(decoyExclude, "utf8"),
            originalDecoyExclude,
          );
          if (layout !== "plain") {
            await rm(join(workspacePath, ".cingcing", ".gitignore"));
            assert.equal(
              git(["check-ignore", ".cingcing/connection.json"], workspacePath)
                .toString()
                .trim(),
              ".cingcing/connection.json",
            );
          }
        });
      if (layout === "plain")
        await assert.rejects(stat(join(workspacePath, ".git")), {
          code: "ENOENT",
        });
    });
  }
});

test("corrupt Git metadata and unwritable exclusions never fall back to plain folders", async (t) => {
  const f = await fixture(t);
  const corrupt = await mkdtemp(join(tmpdir(), "cingcing-corrupt-"));
  t.after(() => rm(corrupt, { recursive: true, force: true }));
  await mkdir(join(corrupt, ".git"));
  const nested = join(corrupt, "nested");
  await mkdir(nested);
  for (const workspacePath of [corrupt, nested]) {
    await assert.rejects(
      f.runtime.writeConnection({ ...f.runtime.project("p1"), workspacePath }),
      /Git/,
    );
    await assert.rejects(
      stat(join(workspacePath, ".cingcing", "connection.json")),
      { code: "ENOENT" },
    );
  }
  await rm(join(f.dir, ".cingcing", "connection.json"));
  await rm(join(f.dir, ".git", "info", "exclude"));
  await mkdir(join(f.dir, ".git", "info", "exclude"));
  await assert.rejects(
    f.runtime.writeConnection(f.runtime.project("p1")),
    /Git/,
  );
  await assert.rejects(stat(join(f.dir, ".cingcing", "connection.json")), {
    code: "ENOENT",
  });
});

test("local credential ignore file cannot redirect writes through a symlink", async (t) => {
  const f = await fixture(t);
  const target = join(f.dir, "keep.txt");
  await writeFile(target, "keep");
  await rm(join(f.dir, ".cingcing", "connection.json"));
  await rm(join(f.dir, ".cingcing", ".gitignore"), { force: true });
  await symlink(target, join(f.dir, ".cingcing", ".gitignore"));
  await assert.rejects(f.runtime.writeConnection(f.runtime.project("p1")));
  assert.equal(await readFile(target, "utf8"), "keep");
  await assert.rejects(stat(join(f.dir, ".cingcing", "connection.json")), {
    code: "ENOENT",
  });
});

test("unauthorized and duplicate Feishu messages cannot trigger duplicate agent work", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  await f.runtime.incoming("p1", {
    eventId: "evil",
    messageId: "e",
    actorId: "stranger",
    chatType: "p2p",
    text: "execute",
  });
  assert.equal(f.prompts.length, before);
  const event = {
    eventId: "event1",
    messageId: "msg1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "chat1",
    text: "先做登录",
  };
  await Promise.all([
    f.runtime.incoming("p1", event),
    f.runtime.incoming("p1", event),
  ]);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.direction === "inbound").length,
    1,
  );
  assert.match(f.prompts.at(-1).text, /先做登录/);
});

test("ordinary outbound waits during quiet hours and flushes later; archived project never sends", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.settings = {
      timezone: "Asia/Shanghai",
      quietStart: 0,
      quietEnd: 23,
      dailyBudget: 10,
    };
  });
  const result = await f.runtime.agentAction("p1", {
    action: "send",
    text: "进展汇总",
  });
  assert.equal(result.status, "queued");
  assert.equal(f.sent.length, 0);
  await f.store.transact((s) => {
    s.settings.quietStart = 22;
    s.settings.quietEnd = 8;
  });
  await f.runtime.tick();
  assert.equal(f.sent.length, 1);
  await f.runtime.setStatus("p1", "archived");
  await assert.rejects(
    f.runtime.agentAction("p1", { action: "send", text: "不应发送" }),
    /暂停|归档/,
  );
});

test("restart marks in-flight submissions uncertain instead of repeating them", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.deliveries.push({
      id: "d1",
      projectId: "p1",
      status: "sending",
      text: "old",
      createdAt: 0,
    });
  });
  const before = f.prompts.length;
  await f.runtime.recover();
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "d1").status,
    "uncertain",
  );
  assert.equal(f.prompts.length, before);
});

test("card candidate is discarded when the mutation-time clock invalidates its source", async (t) => {
  const { runtime, store } = await fixture(t, { git: false });
  const decision = await runtime.agentAction("p1", {
    action: "decide",
    title: "Original decision",
    context: "Synthetic context",
    options: [{ id: "a", label: "A" }],
    urgency: "urgent",
  });
  const original = store.snapshot();
  const refusal = new Error("Synthetic authority change");
  let called = false;
  const now = runtime.clock();
  runtime.clock = () => {
    called = true;
    return now;
  };
  await assert.rejects(runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "clock-initiated-retirement",
    messageId: original.decisions.at(-1).messageId,
    value: { projectId: "p1", decisionId: decision.id, version: 1, choice: "a" },
  }, {
    check() {
      if (called) throw refusal;
    },
  }), refusal);
  assert.equal(called, true);
  assert.deepEqual(store.snapshot(), original);
});

test("decision is delivered only once and stale card is rejected", async (t) => {
  const f = await fixture(t);
  const created = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选方案",
    context: "需要决定",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    urgency: "urgent",
  });
  const before = f.prompts.length;
  const event = {
    eventId: "c1",
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: created.id, version: 1, choice: "a" },
  };
  assert.equal((await f.runtime.card("p1", event)).status, "applied");
  await f.runtime.card("p1", { ...event, eventId: "c2" });
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.store.snapshot().decisions[0].status, "resolved");
});

// B1-新 (fix round 3): the Feishu send receipt names the DM chat it landed
// in. That chat_id is binding-follow evidence ONLY — a generic DM decide
// card keeps its historical chatless decision row (decisionChatType infers
// p2p from the absence), so a real-shape click still applies and the answer
// still reaches the terminal; only a forwarded copy is refused.
test("production card receipts keep DM decide cards chatless and clickable", async (t) => {
  const f = await fixture(t);
  const created = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选方案",
    context: "需要决定",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    urgency: "urgent",
  });
  const saved = f.store.snapshot().decisions.at(-1);
  assert.ok(saved.messageId);
  assert.equal(saved.id, created.id);
  // The receipt's chat_id must not leak into a generic decision: the row
  // stays chatless, so the p2p class inference is untouched.
  assert.equal(saved.chatId, undefined);
  assert.equal(saved.chatType, undefined);
  // The owner's real-shape click in the card's own DM applies and the
  // answer is delivered to the terminal exactly once.
  const before = f.prompts.length;
  const event = {
    eventId: "dm-decide-1",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: saved.messageId,
    value: { projectId: "p1", decisionId: created.id, version: 1, choice: "a" },
  };
  assert.equal((await f.runtime.card("p1", event)).status, "applied");
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.store.snapshot().decisions.at(-1).status, "resolved");
  // A forwarded copy (another message id, same chat) is refused and
  // consumes nothing.
  const copy = {
    ...event,
    eventId: "dm-decide-copy",
    messageId: "om-forwarded",
  };
  const beforeCopy = f.store.snapshot();
  assert.equal((await f.runtime.card("p1", copy)).status, "unauthorized");
  assert.deepEqual(f.store.snapshot(), beforeCopy);
  assert.equal(f.prompts.length, before + 1);
});

test("due checks wake the owner once, with no automatic message to human", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  await f.store.transact((s) => {
    s.projects[0].nextCheckAt = 0;
  });
  await Promise.all([f.runtime.tick(), f.runtime.tick()]);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.sent.length, 0);
  assert.match(f.prompts.at(-1).text, /检查|跟进/);
});

test("pause and rebind finish only after claimed agent submissions, fencing later sends", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise((r) => (entered = r));
  const gate = new Promise((r) => (release = r));
  const calls = [];
  f.runtime.orca.send = async (p) => {
    calls.push(p.terminalHandle);
    entered();
    await gate;
    return { status: "input_accepted" };
  };
  await f.runtime.enqueue("p1", "pending", "message");
  const flushing = f.runtime.flush();
  await started;
  let paused = false;
  const pause = f.runtime.setStatus("p1", "paused").then(() => (paused = true));
  const pauseRace = await Promise.race([
    pause.then(() => "paused"),
    new Promise((r) => setTimeout(() => r("waiting"), 100)),
  ]);
  release();
  assert.equal(pauseRace, "waiting", "pause must fence in-flight submission");
  await Promise.all([flushing, pause]);
  await f.runtime.enqueue("p1", "later", "message");
  await f.runtime.flush();
  assert.deepEqual(calls, ["term1"]);
  // Rebind must likewise wait for an already claimed old-session submission.
  await f.store.transact((s) => (s.projects[0].status = "active"));
  let release2, entered2;
  const started2 = new Promise((r) => (entered2 = r));
  const gate2 = new Promise((r) => (release2 = r));
  f.runtime.orca.send = async (p) => {
    calls.push(p.terminalHandle);
    entered2();
    await gate2;
    return { status: "input_accepted" };
  };
  const flushing2 = f.runtime.flush();
  await started2;
  let rebound = false;
  const rebinding = f.runtime
    .rebind("p1", "term2")
    .then(() => (rebound = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(rebound, false);
  release2();
  await Promise.all([flushing2, rebinding]);
  assert.equal(calls.at(-1), "term2");
});

test("concurrent duplicate bindings cannot persist or rotate existing credentials", async (t) => {
  const f = await fixture(t);
  const base = {
    name: "dup",
    workspacePath: f.dir,
    worktreeId: "new-worktree",
    terminalHandle: "new-term",
    appId: "new-app",
    appSecret: "first",
    ownerId: "owner",
  };
  const results = await Promise.allSettled([
    f.runtime.bind({ ...base, id: "p2" }),
    f.runtime.bind({ ...base, id: "p3", appSecret: "second" }),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(f.store.snapshot().projects.length, 2);
});

test("restart repairs missing bootstrap once and never retries uncertain bootstrap", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.deliveries = [];
    delete s.projects[0].bootstrapStatus;
  });
  const before = f.prompts.length;
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.runtime.project("p1").bootstrapStatus, "delivered");
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  await f.store.transact((s) => {
    s.deliveries = [
      {
        id: "uncertain-bootstrap",
        projectId: "p1",
        kind: "bootstrap",
        status: "sending",
        text: "already possibly sent",
      },
    ];
    s.projects[0].bootstrapStatus = "queued";
  });
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.runtime.project("p1").bootstrapStatus, "failed");
});

test("restart submits a missing bootstrap ahead of owner text durably queued during initialization", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].bootstrapStatus = "queued";
    s.deliveries = [{
      id: "early-owner-message",
      projectId: "p1",
      kind: "message",
      text: "original inbox text",
      status: "queued",
      duringInitialization: true,
      target: f.runtime.pinTarget(s.projects[0]),
      source: { actorId: "ou_owner", chatId: "dm", chatType: "p2p" },
    }];
  });
  const before = f.prompts.length;
  await f.runtime.start();
  const submitted = f.prompts.slice(before).map(({ text }) => text);
  assert.equal(submitted.length, 2);
  assert.match(submitted[0], /你已成为项目负责人/);
  assert.equal(submitted[1], "original inbox text");
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 2);
});

test("allowed groups still cannot submit a decision from a different message", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => (s.projects[0].allowedChatIds = ["group"]));
  const d = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "T",
    context: "C",
    options: [{ id: "a", label: "A" }],
    urgency: "urgent",
  });
  const result = await f.runtime.card("p1", {
    eventId: "bad-card",
    actorId: "ou_owner",
    chatId: "group",
    messageId: "wrong-card",
    value: { projectId: "p1", decisionId: d.id, version: 1, choice: "a" },
  });
  assert.equal(result.status, "unauthorized");
  assert.equal(f.store.snapshot().decisions[0].status, "pending");
});

test("comments require a first bot mention but admit later replies in the same thread", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  f.runtime.connections.get("p1").readComment = async () => {
    reads++;
    return { quote: "selected text" };
  };
  const event = {
    eventId: "comment-1",
    actorId: "ou_owner",
    fileToken: "file",
    fileType: "docx",
    commentId: "thread",
    isMentioned: false,
  };
  const before = f.prompts.length;
  assert.equal((await f.runtime.comment("p1", event)).status, "ignored");
  assert.equal(reads, 0);
  await f.runtime.comment("p1", { ...event, isMentioned: true });
  await f.runtime.comment("p1", { ...event, eventId: "comment-2" });
  assert.equal(reads, 2);
  assert.equal(f.prompts.length, before + 2);
  await f.runtime.comment("p1", {
    ...event,
    eventId: "comment-3",
    commentId: "unrelated",
  });
  assert.equal(reads, 2);
});

test("recovery regenerates absent local token before bootstrapping the owner", async (t) => {
  const f = await fixture(t);
  await f.runtime.secrets.set("token:p1", undefined);
  await f.store.transact((s) => {
    s.deliveries = [];
    delete s.projects[0].bootstrapStatus;
  });
  await f.runtime.start();
  const file = JSON.parse(
    await readFile(join(f.dir, ".cingcing", "connection.json"), "utf8"),
  );
  assert.match(file.token, /^[a-f0-9]{64}$/);
  assert.equal(file.token, await f.runtime.secrets.get("token:p1"));
  assert.equal(file.endpoint, f.runtime.endpoint);
});

test("history searches all project messages and paginates stable ties without crossing projects", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.messages = Array.from({ length: 130 }, (_, i) => ({
      id: "m" + String(i).padStart(3, "0"),
      projectId: "p1",
      text: i % 2 ? "ALPHA work" : "other",
      createdAt: 1000 + Math.floor(i / 2),
      direction: "inbound",
      status: "received",
    }));
    s.messages.push({
      id: "other-project",
      projectId: "p2",
      text: "alpha secret",
      createdAt: 9999,
    });
  });
  let page = await f.runtime.agentAction("p1", {
    action: "history",
    query: "alpha",
    limit: 20,
  });
  assert.equal(page.messages.length, 20);
  assert.equal(page.messages[0].id, "m129");
  assert.equal(page.nextBefore, "m091");
  const ids = page.messages.map((m) => m.id);
  while (page.nextBefore) {
    page = await f.runtime.agentAction("p1", {
      action: "history",
      query: "ALpha",
      limit: 20,
      beforeId: page.nextBefore,
    });
    ids.push(...page.messages.map((m) => m.id));
  }
  assert.equal(ids.length, 65);
  assert.equal(new Set(ids).size, 65);
  assert.equal(ids.at(-1), "m001");
  const older = await f.runtime.agentAction("p1", {
    action: "history",
    before: 1002,
    limit: 100,
  });
  assert.deepEqual(
    older.messages.map((m) => m.id),
    ["m003", "m002", "m001", "m000"],
  );
  assert.equal(
    (await f.runtime.agentAction("p1", { action: "history" })).messages.length,
    50,
  );
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "history",
      beforeId: "other-project",
    }),
    /游标/,
  );
  for (const limit of [0, 101, 1.5])
    await assert.rejects(
      f.runtime.agentAction("p1", { action: "history", limit }),
      /limit/,
    );
});

test("policy action persists effective intervals and snooze without sending a user message", async (t) => {
  const f = await fixture(t);
  const now = f.runtime.clock();
  const result = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "routine",
    checkMinutes: 120,
    reportMinutes: 10080,
    remindMinutes: 1440,
    snoozeMinutes: 1440,
  });
  assert.equal(result.profile, "routine");
  assert.equal(result.policy.checkMs, 7200000);
  assert.equal(result.policy.reportMs, 604800000);
  assert.equal(result.snoozedUntil, now + 86400000);
  assert.equal(result.nextCheckAt, result.snoozedUntil);
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.snapshot().messages.at(-1).kind, "policy-change");
  assert.equal(f.store.snapshot().messages.at(-1).direction, "system");
  const before = f.prompts.length;
  await f.runtime.tick();
  assert.equal(f.prompts.length, before);
  const resumed = await f.runtime.agentAction("p1", {
    action: "policy",
    snoozeMinutes: 0,
  });
  assert.equal(resumed.snoozedUntil, null);
  assert.equal(resumed.nextCheckAt, now + 7200000);
  assert.equal(resumed.policy.reportMs, 604800000);
  for (const input of [
    { checkMinutes: 4 },
    { reportMinutes: 43201 },
    { remindMinutes: Infinity },
    { snoozeMinutes: -1 },
    { profile: "invalid" },
  ])
    await assert.rejects(
      f.runtime.agentAction("p1", { action: "policy", ...input }),
    );
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.kind === "policy-change")
      .length,
    2,
  );
  const focus = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "focus",
  });
  assert.equal(focus.policy.checkMs, 15 * 60000);
  assert.equal(focus.policy.reportMs, 120 * 60000);
  assert.match(f.runtime.context(f.runtime.project("p1")), /beforeId/);
  assert.match(f.runtime.context(f.runtime.project("p1")), /snoozeMinutes/);
});

test("explicit allowed group targets route messages and decisions without enabling arbitrary chats", async (t) => {
  const f = await fixture(t);
  await f.store.transact(
    (s) => (s.projects[0].allowedChatIds = ["group-allowed"]),
  );
  const message = await f.runtime.agentAction("p1", {
    action: "send",
    text: "群内回复",
    chatId: "group-allowed",
    urgency: "urgent",
  });
  assert.equal(message.chatId, "group-allowed");
  assert.equal(f.sent[0].receiveId, "group-allowed");
  assert.equal(f.sent[0].receiveIdType, "chat_id");
  const decision = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "群内决定",
    context: "背景",
    options: [{ id: "a", label: "A" }],
    chatId: "group-allowed",
    urgency: "urgent",
  });
  assert.equal(decision.chatId, "group-allowed");
  assert.equal(f.sent[1].receiveId, "group-allowed");
  assert.equal(f.sent[1].receiveIdType, "chat_id");
  const stored = f.store.snapshot().decisions.find((d) => d.id === decision.id);
  assert.equal(stored.messageId, "om-2");
  const before = f.prompts.length;
  assert.equal(
    (
      await f.runtime.card("p1", {
        eventId: "group-click",
        actorId: "ou_owner",
        chatId: "group-allowed",
        messageId: "om-2",
        value: {
          projectId: "p1",
          decisionId: decision.id,
          version: 1,
          choice: "a",
        },
      })
    ).status,
    "applied",
  );
  assert.equal(f.prompts.length, before + 1);
  for (const action of ["send", "decide"])
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action,
        text: "x",
        title: "t",
        context: "c",
        options: [{ id: "a", label: "A" }],
        chatId: "unapproved",
      }),
      /群/,
    );
  const count = f.sent.length;
  await f.runtime.agentAction("p1", {
    action: "send",
    text: "私信",
    urgency: "urgent",
  });
  assert.equal(f.sent[count].receiveId, "ou_owner");
  assert.equal(f.sent[count].receiveIdType, undefined);
  assert.match(f.runtime.context(f.runtime.project("p1")), /chatId/);
});

test("startup prepares every project token and connection file before dispatching any queued work", async (t) => {
  const f = await fixture(t);
  const secondDir = await mkdtemp(join(tmpdir(), "cingcing-second-"));
  t.after(() => rm(secondDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", secondDir]);
  await f.store.transact((s) => {
    s.projects.push({
      ...s.projects[0],
      id: "p2",
      name: "second",
      appId: "app2",
      worktreeId: "worktree2",
      workspacePath: secondDir,
    });
    s.deliveries.push({
      id: "queued-p2",
      projectId: "p2",
      text: "recover second",
      kind: "message",
      status: "queued",
    });
  });
  await f.runtime.secrets.set("app:p2", "second-secret");
  const seen = [];
  f.runtime.orca.send = async (p) => {
    const file = JSON.parse(
      await readFile(
        join(p.workspacePath, ".cingcing", "connection.json"),
        "utf8",
      ),
    );
    seen.push({
      id: p.id,
      token: file.token,
      mapped: f.runtime.tokens.get(p.id),
    });
    return { status: "input_accepted" };
  };
  await f.runtime.start();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, "p2");
  assert.match(seen[0].token, /^[a-f0-9]{64}$/);
  assert.equal(seen[0].token, seen[0].mapped);
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "queued-p2").status,
    "input_accepted",
  );
});

test("close cancels startup wait and disposes a connection that becomes ready late without sending", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise((r) => (entered = r));
  let closes = 0;
  f.runtime.connectionFactory = () => ({
    connect: () => {
      entered();
      return new Promise((r) => (release = r));
    },
    close: async () => {
      closes++;
    },
  });
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "startup-pending",
      projectId: "p1",
      text: "must not send",
      kind: "message",
      status: "queued",
    }),
  );
  const before = f.prompts.length;
  const startup = f.runtime.start();
  await started;
  const closing = f.runtime.close();
  const race = await Promise.race([
    closing.then(() => "closed"),
    new Promise((r) => setTimeout(() => r("timeout"), 100)),
  ]);
  const startupRace = await Promise.race([
    startup.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((r) => setTimeout(() => r("timeout"), 100)),
  ]);
  release();
  await Promise.allSettled([closing, startup]);
  await new Promise((r) => setImmediate(r));
  assert.equal(race, "closed");
  assert.equal(startupRace, "settled");
  assert.equal(f.prompts.length, before);
  assert.equal(f.runtime.connections.size, 0);
  assert.ok(closes >= 2, "closing also disposes late readiness");
});

test("startup preparation failure leaves that project queued while other projects recover", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects.push({
      ...s.projects[0],
      id: "bad",
      appId: "bad-app",
      worktreeId: "bad-worktree",
      workspacePath: join(f.dir, "missing-directory"),
    });
    s.deliveries.push({
      id: "bad-queued",
      projectId: "bad",
      text: "never submit",
      kind: "message",
      status: "queued",
    });
  });
  let dispatched = 0;
  f.runtime.orca.send = async () => {
    dispatched++;
    return { status: "input_accepted" };
  };
  await f.runtime.start();
  await f.runtime.flush();
  assert.equal(dispatched, 0);
  assert.equal(f.runtime.project("bad").connectionStatus, "error");
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "bad-queued").status,
    "queued",
  );
});

test("close drains submitted sends to durable state before returning and ignores late errors", async (t) => {
  const f = await fixture(t);
  let entered;
  let release;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  f.runtime.connections.get("p1").sendText = async () => {
    entered();
    await pending;
    return { messageId: "late-receipt" };
  };
  const action = f.runtime.agentAction("p1", {
    action: "send",
    text: "pending network",
    urgency: "urgent",
  });
  await started;
  let closed = false;
  const closing = f.runtime.close().then(() => {
    closed = true;
  });
  const race = await Promise.race([
    closing.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 100)),
  ]);
  release();
  await Promise.all([closing, action]);
  assert.equal(
    race,
    "waiting",
    "worker lock must remain held until send result is persisted",
  );
  assert.equal(closed, true);
  const persisted = JSON.parse(
    await readFile(join(f.dir, "state.json"), "utf8"),
  );
  assert.equal(persisted.messages.at(-1).status, "sent");
  assert.equal(persisted.messages.at(-1).externalId, "late-receipt");
  const before = await readFile(join(f.dir, "state.json"), "utf8");
  await f.runtime.markError("p1", "late transport failure");
  assert.equal(await readFile(join(f.dir, "state.json"), "utf8"), before);
});

test("introduction is immediate and durable once across recovery", async (t) => {
  const f = await fixture(t);
  const intros = () =>
    f.store.snapshot().messages.filter((m) => m.kind === "introduction");
  assert.equal(intros().length, 1);
  assert.equal(intros()[0].status, "sent");
  assert.match(intros()[0].text, /项目一 的机器人已连接飞书。负责人初始化尚待确认/);
  assert.match(f.prompts[0].text, /replyTo/);
  await f.runtime.start();
  assert.equal(intros().length, 1);
});

test("direct replies and decisions bypass quiet DND and snooze but progress waits", async (t) => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.store.transact((s) => {
    s.settings ??= {};
    s.settings.dndUntil = f.runtime.clock() + 999999;
    s.settings.dailyBudget = 0;
    s.projects[0].snoozedUntil = f.runtime.clock() + 999999;
    s.projects[0].allowedChatIds = ["group"];
  });
  await f.runtime.incoming("p1", {
    eventId: "reply-origin",
    messageId: "origin",
    actorId: "ou_owner",
    chatId: "group",
    chatType: "group",
    mentionedBot: true,
    text: "现状？",
  });
  const delivery = f.store.snapshot().deliveries.at(-1);
  assert.equal(delivery.source.chatId, "group");
  const reply = await f.runtime.agentAction("p1", {
    action: "send",
    text: "已完成第一步",
    replyTo: delivery.id,
  });
  assert.equal(reply.status, "sent");
  assert.equal(f.sent[0].receiveId, "group");
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "send",
      text: "bad",
      replyTo: "unknown",
    }),
  );
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "send",
      text: "bad",
      replyTo: delivery.id,
      chatId: "elsewhere",
    }),
  );
  await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选择",
    context: "问题",
    options: [{ id: "a", label: "A" }],
  });
  assert.equal(f.sent.length, 2);
  assert.equal(
    (await f.runtime.agentAction("p1", { action: "send", text: "普通进度" }))
      .status,
    "queued",
  );
});

test("cancelled queued cards are cleaned before quiet gating", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.settings ??= {};
    s.settings.dailyBudget = 0; // Inert legacy metadata.
    s.settings.dndUntil = f.runtime.clock() + 999999;
    s.decisions.push({
      id: "old",
      projectId: "p1",
      status: "cancelled",
      expiresAt: 0,
    });
    s.messages.push({
      id: "old-message",
      projectId: "p1",
      direction: "outbound",
      kind: "decision",
      decisionId: "old",
      status: "queued",
    });
  });
  await f.runtime.flush();
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === "old-message").status,
    "cancelled",
  );
});

const nativeSnapshot = (
  pending = [
    {
      id: "occurrence",
      callId: "call",
      sourceRowId: "row",
      questions: [
        { title: "选哪一个？", options: ["甲", "乙"] },
        { title: "补充要求？", options: [] },
      ],
    },
  ],
) => ({
  identity: "term1:pty1:provider1",
  complete: true,
  pending,
  completions: [],
});

async function cardFixture(t, kind, chatType = "group") {
  const f = await fixture(t);
  const chatId = chatType === "group" ? "group" : "dm";
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = chatType === "group" ? [chatId] : [];
  });
  if (kind === "target-picker") {
    f.runtime.orca.targets = async () => [childTarget()];
    await f.runtime.incoming("p1", {
      ...chatEvent("sessions", "/sessions", chatId),
      chatType,
      mentionedBot: true,
    });
  } else if (kind === "native") {
    f.runtime.native = { read: async () => nativeSnapshot() };
    const connection = f.runtime.connections.get("p1");
    f.runtime.connections.delete("p1");
    await f.runtime.syncNative();
    // Exercise persisted native cards with a chat origin, using the real
    // native question and outbound card generation rather than a fake decision.
    await f.store.transact((s) => {
      Object.assign(s.decisions.at(-1), { chatId, chatType });
      Object.assign(s.messages.at(-1), {
        chatId,
        ownerChat: chatType !== "group",
      });
    });
    f.runtime.connections.set("p1", connection);
    await f.runtime.flush();
  } else {
    let replyTo;
    if (chatType === "p2p") {
      await f.runtime.incoming("p1", chatEvent("question", "计划", chatId));
      replyTo = f.store.snapshot().deliveries.at(-1).id;
    }
    await f.runtime.agentAction("p1", {
      action: "decide",
      title: "选方案",
      context: "背景",
      options: [{ id: "a", label: "A" }],
      urgency: "urgent",
      ...(replyTo ? { replyTo } : { chatId }),
    });
  }
  const d = f.store.snapshot().decisions.at(-1);
  assert.ok(d.messageId);
  assert.ok(f.sent.at(-1).card);
  return {
    ...f,
    d,
    event: {
      actorId: "ou_owner",
      eventId: "answer",
      chatId,
      messageId: d.messageId,
      value: {
        projectId: "p1",
        decisionId: d.id,
        version: d.version,
        choice: kind === "target-picker" ? "child" : "a",
      },
      ...(kind === "native"
        ? { formValue: { answer_0: "甲", answer_1: "继续" } }
        : {}),
    },
  };
}

for (const kind of ["ordinary", "native", "target-picker"]) {
  for (const legacy of [false, true]) {
    test(`${kind} cards reject revoked groups${legacy ? " without legacy chatType" : ""} without consuming the decision`, async (t) => {
      const f = await cardFixture(t, kind);
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = [];
        if (legacy) delete s.decisions.at(-1).chatType;
      });
      const before = f.store.snapshot();
      const prompts = f.prompts.length;
      const sent = f.sent.length;
      assert.equal(
        (await f.runtime.card("p1", f.event)).status,
        "unauthorized",
      );
      assert.deepEqual(f.store.snapshot(), before);
      assert.equal(f.prompts.length, prompts);
      assert.equal(f.sent.length, sent);
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = ["group"];
      });
      assert.equal((await f.runtime.card("p1", f.event)).status, "applied");
      if (kind !== "target-picker") {
        const delivery = f.store.snapshot().deliveries.at(-1);
        assert.equal(delivery.source.chatId, "group");
        assert.equal(delivery.source.chatType, "group");
      } else {
        assert.equal(f.store.snapshot().messages.at(-1).ownerChat, false);
      }
    });
  }

  test(`${kind} cards keep private owner chats valid without group permission`, async (t) => {
    const f = await cardFixture(t, kind, "p2p");
    assert.equal((await f.runtime.card("p1", f.event)).status, "applied");
    assert.equal(f.store.snapshot().decisions.at(-1).status, "resolved");
    if (kind !== "target-picker")
      assert.equal(f.store.snapshot().deliveries.at(-1).source.chatType, "p2p");
  });

  test(`${kind} cards bind owner, project, chat, message and version`, async (t) => {
    const f = await cardFixture(t, kind);
    const before = f.store.snapshot();
    const prompts = f.prompts.length;
    for (const patch of [
      { actorId: "ou_other" },
      { value: { ...f.event.value, projectId: "other" } },
      { chatId: "another-group" },
      { chatId: undefined },
      { messageId: "another-card" },
      { messageId: undefined },
      { value: { ...f.event.value, version: 2 } },
    ]) {
      const result = await f.runtime.card("p1", { ...f.event, ...patch });
      assert.notEqual(result.status, "applied", JSON.stringify(patch));
      assert.deepEqual(f.store.snapshot(), before);
      assert.equal(f.prompts.length, prompts);
    }
  });

  test(`${kind} cards recheck group permission after earlier queued changes`, async (t) => {
    const f = await cardFixture(t, kind);
    let release;
    const blocker = f.runtime.serial(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const revoke = f.runtime.serial(() =>
      f.store.transact((s) => {
        s.projects[0].allowedChatIds = [];
      }),
    );
    const before = f.prompts.length;
    const answer = f.runtime.card("p1", f.event);
    release();
    await Promise.all([blocker, revoke]);
    assert.equal((await answer).status, "unauthorized");
    assert.equal(f.store.snapshot().decisions.at(-1).status, "pending");
    assert.equal(
      f.store
        .snapshot()
        .deliveries.some((d) => ["decision", "native-answer"].includes(d.kind)),
      false,
    );
    assert.equal(f.prompts.length, before);
  });
}

for (const kind of ["native", "target-picker"]) {
  test(`${kind} cards recheck permission after an awaited source lookup`, async (t) => {
    const f = await cardFixture(t, kind);
    let release, started;
    const reading = new Promise((resolve) => {
      started = resolve;
    });
    const lookup = () =>
      new Promise((resolve) => {
        release = resolve;
        started();
      });
    if (kind === "native") f.runtime.native.read = lookup;
    else f.runtime.orca.targets = lookup;
    const answer = f.runtime.card("p1", f.event);
    await reading;
    await f.store.transact((s) => {
      s.projects[0].allowedChatIds = [];
    });
    const before = f.store.snapshot();
    const prompts = f.prompts.length;
    release(kind === "native" ? nativeSnapshot() : [childTarget()]);
    assert.equal((await answer).status, "unauthorized");
    assert.deepEqual(f.store.snapshot(), before);
    assert.equal(f.prompts.length, prompts);
  });
}

test("native grouped cards submit quoted answers once after exact source revalidation", async (t) => {
  const f = await fixture(t);
  f.sent.length = 0;
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => structuredClone(snapshot) };
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  const d = f.store.snapshot().decisions.find((d) => d.native);
  assert.equal(d.questions.length, 2);
  const form = f.sent[0].card.body.elements.find((e) => e.tag === "form");
  assert.ok(
    form.elements.some((e) => e.tag === "input" && e.name === "answer_1"),
  );
  const before = f.prompts.length;
  const event = {
    eventId: "native-card",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { choice_0: "0", answer_1: "保持简单" },
  };
  assert.equal((await f.runtime.card("p1", event)).status, "applied");
  assert.ok(
    f.prompts
      .at(-1)
      .text.startsWith(
        "> 选哪一个？\n\n甲\n\n> 补充要求？\n\n保持简单\n交付 ID：",
      ),
  );
  await f.runtime.card("p1", { ...event, eventId: "repeat" });
  assert.equal(f.prompts.length, before + 1);
  await f.runtime.recover();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
});

test("native source identity changes and complete desktop supersession close stale cards", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => structuredClone(snapshot) };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions.find((d) => d.native);
  snapshot = { ...nativeSnapshot([]), complete: false };
  await f.runtime.syncNative();
  assert.equal(
    f.store.snapshot().decisions.find((x) => x.id === d.id).status,
    "pending",
  );
  snapshot = nativeSnapshot([]);
  const before = f.prompts.length;
  const result = await f.runtime.card("p1", {
    eventId: "stale",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "ok" },
  });
  assert.equal(result.status, "superseded");
  assert.equal(f.prompts.length, before);
  assert.equal(
    f.store.snapshot().decisions.find((x) => x.id === d.id).status,
    "superseded",
  );
});

test("native completed replies only mirror known delivered prompts and explicit replies suppress duplicates", async (t) => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.runtime.incoming("p1", {
    eventId: "final-origin",
    messageId: "final-origin",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "private",
    text: "状态",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  let snapshot = {
    ...nativeSnapshot([]),
    completions: [
      { id: "foreign", text: "private desktop data", userText: "unrelated" },
      { id: "answer", text: "已经完成", userText: d.text },
    ],
  };
  f.runtime.native = { read: async () => structuredClone(snapshot) };
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, "已经完成\n\n【IDLE】");
  await f.runtime.agentAction("p1", {
    action: "send",
    replyTo: d.id,
    text: "显式汇报",
  });
  snapshot.completions.push({
    id: "answer-2",
    text: "不应重复",
    userText: d.text,
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 2);
});

test("slow native reads do not hold the mutation queue and binding changes discard snapshots", async (t) => {
  const f = await fixture(t);
  let release;
  f.runtime.native = {
    read: () =>
      new Promise((r) => {
        release = r;
      }),
  };
  const syncing = f.runtime.syncNative();
  await new Promise((r) => setImmediate(r));
  await f.runtime.setStatus("p1", "paused");
  release(nativeSnapshot());
  await syncing;
  assert.equal(f.store.snapshot().decisions.length, 0);
});

test("native forms use supported v2 submit controls and text limits", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot() };
  await f.runtime.syncNative();
  const fields = f.sent[0].card.body.elements[0].elements;
  assert.equal(
    fields.find((e) => e.tag === "button").form_action_type,
    "submit",
  );
  assert.ok(
    fields.filter((e) => e.tag === "input").every((e) => e.max_length <= 1000),
  );
});

test("native unavailable and malformed snapshots retain decisions without affecting bot connection", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const before = f.sent.length;
  snapshot = { identity: "", complete: true, pending: [], completions: [] };
  await f.runtime.syncNative();
  assert.equal(f.runtime.project("p1").nativeStatus, "unavailable");
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
  assert.equal(f.store.snapshot().decisions[0].status, "pending");
  assert.equal(f.sent.length, before);
});

test("native final after an answered question is mirrored to its source chat", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  await f.runtime.card("p1", {
    eventId: "answer-final",
    messageId: d.messageId,
    actorId: "ou_owner",
    chatId: "private",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "其他方案", answer_1: "简洁" },
  });
  const prompt = f.prompts.at(-1).text;
  snapshot = {
    ...nativeSnapshot([]),
    completions: [
      { id: "native-answer-final", text: "按你的选择继续了", userText: prompt },
    ],
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.at(-1).text, "按你的选择继续了\n\n【IDLE】");
  assert.equal(f.sent.at(-1).receiveId, "private");
});

test("legacy projects with prior sent outbound do not receive another introduction", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.messages = s.messages.filter((m) => m.kind !== "introduction");
    s.messages.push({
      id: "legacy",
      projectId: "p1",
      direction: "outbound",
      kind: "message",
      status: "sent",
      text: "hello",
    });
  });
  await f.runtime.start();
  assert.equal(f.sent.length, 0);
  assert.equal(f.runtime.project("p1").introductionEstablished, true);
});

test("native revalidation rejects a new incarnation and spoofed form callbacks", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  const event = {
    eventId: "identity",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { choice_0: "0", answer_1: "yes" },
  };
  assert.equal(
    (await f.runtime.card("p1", { ...event, messageId: "wrong" })).status,
    "unauthorized",
  );
  assert.equal(
    (
      await f.runtime.card("p1", {
        ...event,
        formValue: { choice_0: "300", answer_1: "yes" },
      })
    ).status,
    "invalid",
  );
  const before = f.prompts.length;
  snapshot = { ...nativeSnapshot(), identity: "term1:pty2:provider2" };
  assert.equal((await f.runtime.card("p1", event)).status, "superseded");
  assert.equal(f.prompts.length, before);
});

test("decision card alone does not suppress native final but cross-project and undelivered replyTo fail", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming("p1", {
    messageId: "card-final",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "private",
    text: "决策和进度",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  await f.runtime.agentAction("p1", {
    action: "decide",
    title: "决定",
    context: "选择",
    options: [{ id: "a", label: "A" }],
    replyTo: d.id,
  });
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [
        { id: "card-and-final", userText: d.text, text: "实际结果" },
      ],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.at(-1).text, "实际结果\n\n【IDLE】");
  for (const [projectId, status] of [
    ["other", "input_accepted"],
    ["p1", "queued"],
    ["p1", "uncertain"],
  ]) {
    await f.store.transact((s) => {
      s.deliveries.push({
        id: projectId + status,
        projectId,
        status,
        kind: "message",
        text: "x",
      });
    });
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "send",
        text: "bad",
        replyTo: projectId + status,
      }),
    );
  }
});

test("closing releases native reads and prevents late snapshot writes", async (t) => {
  const f = await fixture(t);
  let release;
  f.runtime.native = {
    read: () =>
      new Promise((r) => {
        release = r;
      }),
  };
  const sync = f.runtime.syncNative();
  await new Promise((r) => setImmediate(r));
  await f.runtime.close();
  await sync;
  release(nativeSnapshot());
  await new Promise((r) => setImmediate(r));
  assert.equal(f.store.snapshot().decisions.length, 0);
});

test("resumed native question requires a new snapshot and can then be answered safely", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot() };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  await f.runtime.setStatus("p1", "paused");
  await f.runtime.setStatus("p1", "active");
  await f.runtime.syncNative();
  const result = await f.runtime.card("p1", {
    eventId: "resumed-answer",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  assert.equal(result.status, "applied");
});

test("native unavailable reads never revive a queued stale card before a fresh snapshot", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  const connection = f.runtime.connections.get("p1");
  f.runtime.connections.delete("p1");
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 0);
  snapshot = nativeSnapshot([]);
  await f.runtime.syncNative();
  f.runtime.connections.set("p1", connection);
  await f.runtime.flush();
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.kind === "decision").status,
    "cancelled",
  );
});

test("native answer revalidation runs after earlier queued mutations, immediately before submit", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  let release;
  const blocker = f.runtime.serial(
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  await new Promise((r) => setImmediate(r));
  const before = f.prompts.length;
  const answer = f.runtime.card("p1", {
    eventId: "late-answer",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  await new Promise((r) => setImmediate(r));
  snapshot = nativeSnapshot([]);
  release();
  await blocker;
  assert.equal((await answer).status, "superseded");
  assert.equal(f.prompts.length, before);
});

test("native answer quotes flatten CR and LF runs exactly as Orca askAnswerQuote", async (t) => {
  const f = await fixture(t);
  const snapshot = nativeSnapshot([
    {
      id: "multiline",
      callId: "call",
      sourceRowId: "row",
      questions: [{ title: "第一行\r\n第二行\n\n第三行\r末行", options: [] }],
    },
  ]);
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  const result = await f.runtime.card("p1", {
    eventId: "multiline-answer",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "自由回答" },
  });
  assert.equal(result.status, "applied");
  assert.ok(
    f.prompts
      .at(-1)
      .text.startsWith("> 第一行 第二行 第三行 末行\n\n自由回答\n交付 ID："),
  );
});

test("incomplete matching native snapshot cannot authorize an answer", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  snapshot = { ...snapshot, complete: false };
  const before = f.prompts.length;
  const result = await f.runtime.card("p1", {
    eventId: "incomplete-answer",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  assert.equal(result.status, "unavailable");
  assert.equal(f.prompts.length, before);
  assert.equal(f.store.snapshot().decisions[0].status, "pending");
  assert.equal(
    f.store.snapshot().deliveries.some((d) => d.kind === "native-answer"),
    false,
  );
});

test("blocked native answer never replays into a rebound terminal", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot() };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  const attempted = [];
  f.runtime.orca.send = async (p, text) => {
    attempted.push({ terminal: p.terminalHandle, text });
    return { status: "blocked" };
  };
  const result = await f.runtime.card("p1", {
    eventId: "blocked-answer",
    messageId: d.messageId,
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  assert.equal(result.deliveryStatus, "blocked");
  const answerText = attempted[0].text;
  await f.runtime.rebind("p1", "replacement-terminal");
  await f.runtime.flush();
  assert.equal(attempted.filter((x) => x.text === answerText).length, 1);
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.kind === "native-answer")
      .status,
    "blocked",
  );
});

test("generic delivery flush quarantines queued native answers instead of replaying them", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "legacy-queued-native",
      projectId: "p1",
      kind: "native-answer",
      text: "> old question\n\nold answer",
      status: "queued",
    }),
  );
  const before = f.prompts.length;
  await f.runtime.flush();
  assert.equal(f.prompts.length, before);
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "legacy-queued-native")
      .status,
    "blocked",
  );
});

test("native answer carries its own replyTo so explicit owner reply suppresses its final mirror", async (t) => {
  const f = await fixture(t);
  let snapshot = nativeSnapshot();
  f.runtime.native = { read: async () => snapshot };
  await f.runtime.syncNative();
  const d = f.store.snapshot().decisions[0];
  await f.runtime.card("p1", {
    eventId: "reply-instructions",
    messageId: d.messageId,
    actorId: "ou_owner",
    chatId: "private",
    value: { projectId: "p1", decisionId: d.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  const delivery = f.store
    .snapshot()
    .deliveries.find((d) => d.kind === "native-answer");
  assert.ok(f.prompts.at(-1).text.includes(`"replyTo":"${delivery.id}"`));
  assert.equal(delivery.text, f.prompts.at(-1).text);
  assert.ok(
    delivery.text.startsWith("> 选哪一个？\n\n甲\n\n> 补充要求？\n\n继续"),
  );
  await f.runtime.agentAction("p1", {
    action: "send",
    text: "实际汇报",
    replyTo: delivery.id,
  });
  const before = f.sent.length;
  snapshot = {
    ...nativeSnapshot([]),
    completions: [
      {
        id: "answer-explicit-final",
        text: "桌面最终结果",
        userText: delivery.text,
      },
    ],
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.length, before);
});

test("failed sends retain only safe diagnostics and never automatically replay", async (t) => {
  const f = await fixture(t);
  for (const [code, expected] of [
    ["API_230002", "API_230002"],
    ["TIMEOUT", "TIMEOUT"],
    ["TRANSPORT_ERROR", "TRANSPORT_ERROR"],
    ["secret-from-server", "UNKNOWN"],
  ]) {
    f.runtime.connections.get("p1").sendText = async () => {
      throw Object.assign(new Error("secret-request-headers"), { code });
    };
    const message = await f.runtime.agentAction("p1", {
      action: "send",
      text: "诊断测试",
      urgency: "urgent",
    });
    assert.equal(message.status, "uncertain");
    assert.equal(message.errorCode, expected);
    assert.equal(typeof message.attemptedAt, "number");
    assert.equal(typeof message.failedAt, "number");
    assert.ok(message.failedAt >= message.attemptedAt);
    assert.ok(
      !JSON.stringify(f.store.snapshot()).includes("secret-request-headers"),
    );
    assert.ok(
      !JSON.stringify(f.store.snapshot()).includes("secret-from-server"),
    );
  }
  f.runtime.connections.get("p1").sendText = async () => {
    throw new Error("must not replay");
  };
  const before = f.store.snapshot().messages;
  await f.runtime.flush();
  assert.deepEqual(f.store.snapshot().messages, before);
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.status === "uncertain").length,
    4,
  );
});

test("session choice pins inbound deliveries and clear bypasses conversation wrapping", async (t) => {
  const f = await fixture(t);
  const child = {
    id: "child",
    label: "子会话",
    terminalHandle: "child",
    worktreeId: "r::/child",
    workspacePath: "/child",
    harness: "codex",
  };
  f.runtime.orca.targets = async () => [child];
  f.runtime.orca.command = async (p, text) => {
    f.prompts.push({ p, text });
    return { status: "input_accepted" };
  };
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "sessions",
    chatId: "dm",
    text: "/sessions",
  });
  const card = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "target-picker");
  assert.ok(card);
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "choose",
    messageId: card.messageId,
    chatId: "dm",
    value: {
      projectId: "p1",
      decisionId: card.id,
      version: 1,
      choice: "child",
    },
  });
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "hello",
    chatId: "dm",
    text: "继续子任务",
  });
  assert.equal(f.prompts.at(-1).p.terminalHandle, "child");
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "clear",
    chatId: "dm",
    text: "/clear",
  });
  assert.equal(f.prompts.at(-1).text, "/clear");
  assert.equal(f.prompts.at(-1).p.terminalHandle, "child");
});

const childTarget = (harness = "codex") => ({
  id: "child",
  label: "子会话",
  terminalHandle: "child",
  worktreeId: "r::/child",
  workspacePath: "/child",
  harness,
});
const chatEvent = (messageId, text, chatId = "dm") => ({
  actorId: "ou_owner",
  messageId,
  chatId,
  chatType: "p2p",
  text,
});
async function setChild(f, harness = "codex") {
  const child = childTarget(harness);
  f.runtime.orca.targets = async () => [child];
  await f.store.transact((s) => {
    s.projects[0].targets = [child];
    s.projects[0].defaultTarget = child.id;
  });
  return child;
}

async function sessionAuthFixture(t, chatType) {
  const f = await fixture(t);
  await setChild(f);
  const chatId = chatType === "group" ? "group" : "dm";
  await f.store.transact((s) => {
    const p = s.projects[0];
    p.allowedChatIds = chatType === "group" ? [chatId] : [];
    p.chatTargets = { [chatId]: "child" };
    s.decisions.push({
      id: "keep-decision",
      projectId: "p1",
      status: "pending",
    });
    s.deliveries.push({
      id: "keep-queued",
      projectId: "p1",
      status: "queued",
      kind: "message",
      text: "keep queued",
    });
  });
  const commands = [];
  f.runtime.orca.command = async (p, text) => {
    commands.push({ p, text });
    return { status: "input_accepted" };
  };
  return {
    ...f,
    commands,
    event: (text) => ({
      ...chatEvent("auth-command", text, chatId),
      chatType,
      mentionedBot: true,
    }),
  };
}

const revokeSessionAccess = (s, change) => {
  const p = s.projects[0];
  if (change === "revoke") p.allowedChatIds = [];
  else if (change === "pause") p.status = "paused";
  else p.ownerId = "ou_replacement";
};

test("session commands recheck queued authorization without consuming state", async (t) => {
  for (const command of ["/clear", "/new", "/owner", "/sessions", "/agents"]) {
    for (const chatType of ["group", "p2p"]) {
      for (const change of chatType === "group"
        ? ["revoke", "pause", "owner"]
        : ["pause", "owner"]) {
        await t.test(`${command}: ${chatType} ${change}`, async (t) => {
          const f = await sessionAuthFixture(t, chatType);
          let release;
          const blocker = f.runtime.serial(
            () =>
              new Promise((resolve) => {
                release = resolve;
              }),
          );
          await new Promise((resolve) => setImmediate(resolve));
          let before;
          const update = f.runtime.serial(async () => {
            await f.store.transact((s) => revokeSessionAccess(s, change));
            before = f.store.snapshot();
          });
          const sent = f.sent.length,
            prompts = f.prompts.length;
          const incoming = f.runtime.incoming("p1", f.event(command));
          release();
          await Promise.all([blocker, update, incoming]);
          assert.equal(f.commands.length, 0);
          assert.equal(f.sent.length, sent);
          assert.equal(f.prompts.length, prompts);
          assert.deepEqual(f.store.snapshot(), before);
        });
      }
    }
  }
});

test("session discovery rechecks authorization after asynchronous lookup", async (t) => {
  for (const command of ["/sessions", "/agents"]) {
    for (const chatType of ["group", "p2p"]) {
      for (const change of chatType === "group"
        ? ["revoke", "pause", "owner"]
        : ["pause", "owner"]) {
        await t.test(`${command}: ${chatType} ${change}`, async (t) => {
          const f = await sessionAuthFixture(t, chatType);
          let release, started;
          const reading = new Promise((resolve) => {
            started = resolve;
          });
          f.runtime.orca.targets = () =>
            new Promise((resolve) => {
              release = resolve;
              started();
            });
          const incoming = f.runtime.incoming("p1", f.event(command));
          await reading;
          await f.store.transact((s) => revokeSessionAccess(s, change));
          const before = f.store.snapshot(),
            sent = f.sent.length,
            prompts = f.prompts.length;
          release([childTarget()]);
          await incoming;
          assert.equal(f.commands.length, 0);
          assert.equal(f.sent.length, sent);
          assert.equal(f.prompts.length, prompts);
          assert.deepEqual(f.store.snapshot(), before);
        });
      }
    }
  }
});

test("session commands require group mention and preserve private owner behavior", async (t) => {
  for (const command of ["/clear", "/new", "/owner", "/sessions", "/agents"]) {
    await t.test(`${command}: group mention required`, async (t) => {
      const f = await sessionAuthFixture(t, "group");
      const before = f.store.snapshot();
      // Exercise the command entry directly so its own authorization is tested.
      await f.runtime.sessionInput(
        "p1",
        { ...f.event(command), mentionedBot: false },
        command,
      );
      assert.equal(f.commands.length, 0);
      assert.equal(f.sent.length, 0);
      assert.deepEqual(f.store.snapshot(), before);
    });
    await t.test(`${command}: private owner allowed`, async (t) => {
      const f = await sessionAuthFixture(t, "p2p");
      await f.runtime.incoming("p1", f.event(command));
      const state = f.store.snapshot();
      assert.equal(
        state.events.filter((e) => e.id === "p1:message:auth-command").length,
        1,
      );
      if (["/clear", "/new"].includes(command)) {
        assert.equal(f.commands.length, 1);
        assert.equal(f.commands[0].text, command);
        assert.equal(f.commands[0].p.terminalHandle, "child");
      } else if (command === "/owner") {
        assert.equal(f.commands.length, 0);
        assert.equal(state.projects[0].chatTargets.dm, "owner");
      } else {
        assert.equal(f.commands.length, 0);
        assert.equal(state.decisions.at(-1).kind, "target-picker");
        assert.equal(state.decisions.at(-1).options[0].id, "child");
        assert.ok(state.decisions.at(-1).messageId);
      }
    });
  }
});

test("child decisions retain the original target after the chat switches to owner", async (t) => {
  const f = await fixture(t);
  await setChild(f);
  await f.runtime.incoming("p1", chatEvent("child-question", "计划"));
  const origin = f.store.snapshot().deliveries.at(-1);
  const decision = await f.runtime.agentAction("p1", {
    action: "decide",
    replyTo: origin.id,
    title: "选项",
    context: "背景",
    options: [{ id: "a", label: "A" }],
  });
  await f.runtime.incoming("p1", chatEvent("owner-switch", "/owner"));
  const stored = f.store.snapshot().decisions.find((d) => d.id === decision.id);
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "child-decision-answer",
    chatId: "dm",
    messageId: stored.messageId,
    value: { projectId: "p1", decisionId: stored.id, version: 1, choice: "a" },
  });
  assert.equal(f.prompts.at(-1).p.terminalHandle, "child");
  assert.equal(f.store.snapshot().deliveries.at(-1).target.id, "child");
});

test("Pi final correlation requires source occurrence timestamps and drops ambiguous duplicate text", async (t) => {
  const f = await fixture(t);
  await setChild(f, "pi");
  await f.runtime.incoming("p1", chatEvent("pi-one", "继续", "chat-a"));
  const first = f.store.snapshot().deliveries.at(-1);
  assert.ok(first.text.startsWith("继续\n"));
  assert.ok(first.text.includes(first.id));
  f.advance(10000);
  await f.runtime.incoming("p1", chatEvent("pi-two", "继续", "chat-b"));
  const second = f.store.snapshot().deliveries.at(-1);
  let completions = [
    {
      id: "pi-final-two",
      text: "第二个回复",
      userText: second.text,
      userId: "user-two",
      userTimestamp: second.createdAt,
      timestamp: second.createdAt + 10,
    },
  ];
  f.runtime.native = {
    read: async (p) => ({
      ...nativeSnapshot([]),
      identity: p.terminalHandle,
      completions: p.targetId === "child" ? completions : [],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.at(-1).receiveId, "chat-b");
  assert.match(f.sent.at(-1).text, /第二个回复/);
  const before = f.sent.length;
  completions = [
    {
      id: "desktop-later",
      text: "桌面秘密",
      userText: second.text,
      userId: "desktop-user",
      userTimestamp: second.createdAt + 5000,
      timestamp: second.createdAt + 6000,
    },
  ];
  await f.runtime.syncNative();
  assert.equal(f.sent.length, before);
  completions = [
    {
      id: "missing-time",
      text: "不应转发",
      userText: second.text,
      timestamp: second.createdAt + 100,
    },
  ];
  await f.runtime.syncNative();
  assert.equal(f.sent.length, before);
  await f.runtime.incoming("p1", chatEvent("pi-three", "继续", "chat-c"));
  await f.store.transact((s) => {
    s.deliveries.at(-1).text = second.text;
  });
  completions = [
    {
      id: "ambiguous",
      text: "歧义",
      userText: second.text,
      userId: "user-ambiguous",
      userTimestamp: second.createdAt,
      timestamp: second.createdAt + 200,
    },
  ];
  await f.runtime.syncNative();
  assert.equal(f.sent.length, before);
  assert.ok(first.id !== second.id);
});

test("clear fences later inbound messages and removes historical context from followups", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming("p1", chatEvent("old-secret", "OLD_CONTEXT_MARKER"));
  let release, entered;
  const started = new Promise((r) => (entered = r));
  f.runtime.orca.command = async () => {
    entered();
    return new Promise(
      (r) => (release = () => r({ status: "input_accepted" })),
    );
  };
  const clearing = f.runtime.incoming("p1", chatEvent("clear-owner", "/clear"));
  await started;
  const later = f.runtime.incoming(
    "p1",
    chatEvent("later-new", "NEW_CONTEXT_MARKER"),
  );
  await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([clearing, later]);
  const delivery = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "later-new");
  assert.equal(delivery.status, "input_accepted");
  assert.ok(!delivery.text.includes("OLD_CONTEXT_MARKER"));
  assert.ok(
    !f.runtime.context(f.runtime.project("p1")).includes("OLD_CONTEXT_MARKER"),
  );
  await f.store.transact((s) => {
    s.projects[0].nextCheckAt = 0;
  });
  await f.runtime.tick();
  assert.ok(!f.prompts.at(-1).text.includes("OLD_CONTEXT_MARKER"));
});

test("accepted owner reset persists its receipt and native fence beside an unknown report fault", async (t) => {
  const f = await fixture(t, { git: false });
  const project = f.runtime.project("p1");
  const anchor = {
    version: 1,
    worktreeId: project.worktreeId,
    workspacePath: project.workspacePath,
    harness: project.harness,
    providerId: "provider-before-reset",
    providerKey: "session_id",
    transcriptPath: join(f.dir, "fixture-transcript.jsonl"),
  };
  await f.store.transact((s) => {
    s.projects[0].nativeSessions = {
      owner: { anchor, terminalHandle: project.terminalHandle },
    };
  });
  await f.runtime.incoming("p1", chatEvent("before-reset", "original message"));
  const wake = await failReportWake(f);
  const notices = reportNotices(f.store);
  assert.equal(wake.status, "uncertain");
  assert.ok(wake.reportFault);

  const commands = [];
  f.runtime.orca.command = async (target, text) => {
    commands.push([target.terminalHandle, text]);
    return { status: "input_accepted" };
  };
  assert.deepEqual(
    await f.runtime.incoming("p1", chatEvent("reset-with-fault", "/clear")),
    { status: "received" },
  );
  assert.deepEqual(commands, [[project.terminalHandle, "/clear"]]);

  const store = new Store(f.store.file);
  await store.load();
  const saved = store.snapshot();
  const reset = saved.deliveries.find(
    (d) => d.source?.messageId === "reset-with-fault",
  );
  assert.equal(reset.status, "input_accepted");
  assert.deepEqual(saved.projects[0].resetTargets.owner, {
    at: f.runtime.clock(),
    deliveryId: reset.id,
  });
  assert.deepEqual(saved.projects[0].nativeResetFences.owner, {
    previousAnchor: anchor,
  });
  assert.equal(saved.projects[0].nativeSessions.owner, undefined);
  assert.equal(
    saved.deliveries.find((d) => d.source?.messageId === "before-reset")
      .contextReset,
    true,
  );
  assert.deepEqual(saved.deliveries.find((d) => d.id === wake.id), wake);
  assert.deepEqual(reportNotices(store), notices);
});

test("child clear closes only that target native cards and native answer records target", async (t) => {
  const f = await fixture(t);
  await setChild(f);
  f.runtime.native = {
    read: async (p) => ({ ...nativeSnapshot(), identity: p.terminalHandle }),
  };
  await f.runtime.syncNative();
  const owner = f.store
      .snapshot()
      .decisions.find((d) => d.native?.targetId === null),
    child = f.store
      .snapshot()
      .decisions.find((d) => d.native?.targetId === "child");
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "native-child-answer",
    chatId: "dm",
    messageId: child.messageId,
    value: { projectId: "p1", decisionId: child.id, version: 1 },
    formValue: { answer_0: "甲", answer_1: "继续" },
  });
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.kind === "native-answer").target
      .id,
    "child",
  );
  await f.store.transact((s) => {
    s.decisions.find((d) => d.id === child.id).status = "pending";
  });
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await f.runtime.incoming("p1", chatEvent("clear-child", "/clear"));
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === child.id).status,
    "superseded",
  );
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === owner.id).status,
    "pending",
  );
});

test("choosing owner session canonicalizes native final routing", async (t) => {
  const f = await fixture(t);
  const p = f.runtime.project("p1");
  const owner = {
    id: p.terminalHandle,
    label: "负责人",
    terminalHandle: p.terminalHandle,
    worktreeId: p.worktreeId,
    workspacePath: p.workspacePath,
    harness: p.harness,
  };
  f.runtime.orca.targets = async () => [owner];
  await f.runtime.incoming("p1", chatEvent("owner-list", "/sessions"));
  const picker = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "target-picker");
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "pick-owner",
    chatId: "dm",
    messageId: picker.messageId,
    value: {
      projectId: "p1",
      decisionId: picker.id,
      version: 1,
      choice: owner.id,
    },
  });
  await f.runtime.incoming("p1", chatEvent("owner-new", "状态"));
  const delivery = f.store.snapshot().deliveries.at(-1);
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [
        { id: "owner-final", text: "负责人答复", userText: delivery.text },
      ],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.at(-1).text, "负责人答复\n\n【IDLE】");
});

test("missing selected target and stale picker choices never fall back to owner", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].defaultTarget = "missing";
  });
  const before = f.prompts.length;
  await assert.rejects(
    f.runtime.incoming("p1", chatEvent("missing-target", "继续")),
  );
  assert.equal(f.prompts.length, before);
  const child = await setChild(f);
  await f.runtime.incoming("p1", chatEvent("list-stale", "/agents"));
  const picker = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "target-picker");
  f.runtime.orca.targets = async () => [
    { ...child, terminalHandle: "replacement", workspacePath: "/different" },
  ];
  const result = await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "stale-pick",
    chatId: "dm",
    messageId: picker.messageId,
    value: {
      projectId: "p1",
      decisionId: picker.id,
      version: 1,
      choice: "child",
    },
  });
  assert.equal(result.status, "unavailable");
});

test("clear invalidates old final correlations and in-flight native snapshots", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming("p1", chatEvent("before-clear", "OLD_TURN"));
  const old = f.store.snapshot().deliveries.at(-1);
  let release;
  f.runtime.native = { read: () => new Promise((r) => (release = r)) };
  const syncing = f.runtime.syncNative();
  await new Promise((r) => setImmediate(r));
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await f.runtime.incoming("p1", chatEvent("reset-correlations", "/clear"));
  const before = f.sent.length;
  release({
    ...nativeSnapshot(),
    completions: [
      { id: "old-final-after-reset", text: "过时回复", userText: old.text },
    ],
  });
  await syncing;
  assert.equal(f.sent.length, before);
  assert.equal(f.store.snapshot().decisions.filter((d) => d.native).length, 0);
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [
        { id: "old-final-replay", text: "过时回复", userText: old.text },
      ],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.length, before);
});

test("queued owner input follows the owner rebind (§4.4 panel re-pin)", async (t) => {
  const f = await fixture(t);
  f.runtime.unreadyProjects.add("p1");
  await f.runtime.incoming("p1", chatEvent("owner-pinned", "必须留在原会话"));
  await f.runtime.rebind("p1", "other-owner");
  f.runtime.unreadyProjects.delete("p1");
  await f.runtime.flush();
  // §4.4: a queued owner-lane row is re-pinned onto the new binding — its
  // old-session anchor is cleared (row content is not consulted) so the
  // message follows the new owner and the user never resends it.
  const d = f.store
    .snapshot()
    .deliveries.find((x) => x.source?.messageId === "owner-pinned");
  assert.equal(d.status, "input_accepted");
  assert.equal(d.followedFrom.terminalHandle, "term1");
  assert.equal(d.followedFrom.harness, "codex");
  assert.equal(d.followedFrom.bindingRevision, 0);
  assert.ok(f.prompts.some((x) => x.text.includes("必须留在原会话")));
});

test("blocked selected target gives one visible notice and never reroutes or retries", async (t) => {
  const f = await fixture(t);
  await setChild(f, "pi");
  const calls = [];
  f.runtime.orca.send = async (p) => {
    calls.push(p.terminalHandle);
    return { status: "blocked", error: "arbitrary upstream secret" };
  };
  await f.runtime.incoming("p1", chatEvent("pi-blocked", "你好"));
  assert.deepEqual(calls, ["child"]);
  assert.equal(f.sent.at(-1).receiveId, "dm");
  assert.match(f.sent.at(-1).text, /未能提交|不可用/);
  assert.ok(!f.sent.at(-1).text.includes("secret"));
  const before = f.sent.length;
  await f.runtime.flush();
  assert.equal(f.sent.length, before);
  assert.deepEqual(calls, ["child"]);
});

test("child reply mirror question and decision records stay out of owner history", async (t) => {
  const f = await fixture(t);
  const child = await setChild(f);
  await f.runtime.incoming(
    "p1",
    chatEvent("tag-origin-one", "child request one"),
  );
  const first = f.store.snapshot().deliveries.at(-1);
  await f.runtime.agentAction("p1", {
    action: "send",
    replyTo: first.id,
    text: "CHILD_EXPLICIT_MARKER",
  });
  await f.runtime.incoming(
    "p1",
    chatEvent("tag-origin-two", "child request two"),
  );
  const second = f.store.snapshot().deliveries.at(-1);
  const generic = await f.runtime.agentAction("p1", {
    action: "decide",
    replyTo: second.id,
    title: "CHILD_DECISION_MARKER",
    context: "背景",
    options: [{ id: "a", label: "A" }],
  });
  const stored = f.store.snapshot().decisions.find((d) => d.id === generic.id);
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "tag-generic-answer",
    chatId: "dm",
    messageId: stored.messageId,
    value: { projectId: "p1", decisionId: stored.id, version: 1, choice: "a" },
  });
  const native = nativeSnapshot([
    {
      id: "tag-native",
      callId: "call",
      sourceRowId: "row",
      questions: [{ title: "CHILD_QUESTION_MARKER", options: [] }],
    },
  ]);
  f.runtime.native = {
    read: async (p) =>
      p.targetId === "child"
        ? {
            ...native,
            identity: "child",
            completions: [
              {
                id: "tag-final",
                userText: second.text,
                text: "CHILD_MIRROR_MARKER",
              },
            ],
          }
        : { ...nativeSnapshot([]), identity: "owner" },
  };
  await f.runtime.syncNative();
  const question = f.store
    .snapshot()
    .decisions.find((d) => d.native?.targetId === "child");
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "tag-native-answer",
    chatId: "dm",
    messageId: question.messageId,
    value: { projectId: "p1", decisionId: question.id, version: 1 },
    formValue: { answer_0: "CHILD_ANSWER_MARKER" },
  });
  const p = f.runtime.project("p1"),
    ownerHistory = f.runtime.context(p),
    childHistory = f.runtime.context(f.runtime.targetProject(p, child));
  for (const marker of [
    "CHILD_EXPLICIT_MARKER",
    "CHILD_DECISION_MARKER",
    "CHILD_QUESTION_MARKER",
    "CHILD_MIRROR_MARKER",
    "CHILD_ANSWER_MARKER",
  ]) {
    assert.ok(!ownerHistory.includes(marker), `owner must exclude ${marker}`);
    assert.ok(childHistory.includes(marker), `child must include ${marker}`);
    assert.ok(
      f.store
        .snapshot()
        .messages.filter((m) => m.text?.includes(marker))
        .every((m) => m.target?.id === "child"),
    );
  }
});

test("owner proactive sends are labeled when a different target is the default", async (t) => {
  const f = await fixture(t);
  await setChild(f, "pi");
  const result = await f.runtime.agentAction("p1", {
    action: "send",
    text: "负责人汇报",
    urgency: "urgent",
  });
  assert.equal(result.text, "【核心负责人】\n负责人汇报");
  assert.equal(result.target.id, "owner");
});

test("connection health follows reconnects and ignores disposed connection callbacks", async (t) => {
  const f = await fixture(t);
  let observed;
  f.runtime.connectionFactory = (opts) => {
    observed = opts;
    return { connect: async () => {}, close: async () => {} };
  };
  await f.runtime.connect("p1");
  const old = observed;
  await observed.onHealth({ status: "reconnecting" });
  assert.equal(f.runtime.project("p1").connectionStatus, "reconnecting");
  await observed.onHealth({ status: "connected" });
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
  await f.runtime.connect("p1");
  await old.onHealth({ status: "reconnecting" });
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
});

test("recovered relative-date questions retain the original send-time anchor", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "recovered",
    chatId: "dm",
    chatType: "p2p",
    source: "feishu-recovered",
    text: "昨天行情如何",
    originalCreatedAt: Date.UTC(2026, 10, 10, 1),
  });
  assert.match(f.prompts.at(-1).text, /2026-11-10T01:00:00.000Z/);
  assert.match(f.prompts.at(-1).text, /相对日期/);
});

test("project images and files upload through the original reply chat without storing bytes", async (t) => {
  const f = await fixture(t);
  const path = join(f.dir, "screen.png");
  await writeFile(
    path,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jljkAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "image-request",
    chatId: "dm",
    chatType: "p2p",
    text: "截图",
  });
  const d = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "image-request");
  const c = f.runtime.connections.get("p1");
  c.sendImage = async (args) => {
    assert.equal(args.receiveId, "dm");
    assert.ok(Buffer.isBuffer(args.data));
    return { messageId: "image-sent" };
  };
  c.sendFile = async (args) => {
    assert.equal(args.fileName, "screen.png");
    return { messageId: "file-sent" };
  };
  const img = await f.runtime.agentAction("p1", {
    action: "send-image",
    path,
    replyTo: d.id,
  });
  assert.equal(img.status, "sent");
  assert.equal(img.kind, "image");
  assert.equal(img.externalId, "image-sent");
  const file = await f.runtime.agentAction("p1", {
    action: "send-file",
    path,
    replyTo: d.id,
  });
  assert.equal(file.status, "sent");
  assert.equal(file.kind, "file");
  assert.ok(!JSON.stringify(f.store.snapshot()).includes("iVBORw0KGgo"));
  assert.ok(!JSON.stringify(f.store.snapshot()).includes('"type":"Buffer"'));
  await assert.rejects(() =>
    f.runtime.agentAction("p1", {
      action: "send-image",
      path: "/etc/passwd",
      replyTo: d.id,
    }),
  );
});

test("Pi journal rows may appear shortly after the terminal acceptance receipt", async (t) => {
  const f = await fixture(t);
  await setChild(f, "pi");
  await f.runtime.incoming("p1", chatEvent("pi-late-journal", "查询", "dm"));
  const d = f.store.snapshot().deliveries.at(-1);
  f.runtime.native = {
    read: async (p) => ({
      ...nativeSnapshot([]),
      identity: p.terminalHandle,
      completions:
        p.targetId === "child"
          ? [
              {
                id: "late-journal-final",
                text: "已完成",
                userText: d.text,
                userId: "persisted-user",
                userTimestamp: d.updatedAt + 2,
                timestamp: d.updatedAt + 1000,
              },
            ]
          : [],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.at(-1).receiveId, "dm");
  assert.match(f.sent.at(-1).text, /已完成/);
});

test("attachment delivery keys prevent repeat uploads and unkeyed changed files require an explicit version", async (t) => {
  const f = await fixture(t),
    path = join(f.dir, "report.pdf");
  await writeFile(path, "version one");
  const c = f.runtime.connections.get("p1");
  c.sendFile = async () => ({ messageId: "one" });
  const a = await f.runtime.agentAction("p1", {
    action: "send-file",
    path,
    deliveryKey: "report-v1",
  });
  c.sendFile = async () => {
    throw Error("duplicate upload");
  };
  await writeFile(path, "metadata changed");
  const b = await f.runtime.agentAction("p1", {
    action: "send-file",
    path,
    deliveryKey: "report-v1",
  });
  assert.equal(b.id, a.id);
  assert.equal(b.duplicate, true);
  await assert.rejects(
    () => f.runtime.agentAction("p1", { action: "send-file", path }),
    /同名/,
  );
});

const documentReceipt = {
  documentId: "doc-1",
  url: "https://example.feishu.cn/docx/doc-1",
  format: "rich_text",
  ownerAccess: "granted",
};
const reportMarkdown =
  "# 每周报告\r\n\r\n| 项目 | 结果 |\r\n| --- | --- |\r\n| 收入 | **增长** |\r\n";
async function prepareDocument(t) {
  const f = await fixture(t);
  f.path = join(f.dir, "weekly.md");
  await writeFile(f.path, reportMarkdown);
  f.publications = [];
  f.runtime.connections.get("p1").publishDocument = async (args) => {
    f.publications.push(args);
    return documentReceipt;
  };
  return f;
}

test("publish-document persists its cloud receipt before sending only a short link to the original private chat", async (t) => {
  const f = await prepareDocument(t);
  await f.runtime.incoming("p1", chatEvent("report-request", "报告"));
  const origin = f.store.snapshot().deliveries.at(-1);
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 60 });
  const c = f.runtime.connections.get("p1");
  c.sendText = async (args) => {
    const persisted = JSON.parse(
      await readFile(join(f.dir, "state.json"), "utf8"),
    );
    const doc = persisted.messages.find((m) => m.kind === "document");
    assert.deepEqual(doc.document, documentReceipt);
    assert.equal(doc.status, "sending");
    f.sent.push(args);
    return { messageId: "doc-link" };
  };
  const result = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "每周报告",
    replyTo: origin.id,
  });
  assert.equal(result.kind, "document");
  assert.equal(result.status, "sent");
  assert.equal(result.externalId, "doc-link");
  assert.deepEqual(f.publications, [
    { title: "每周报告", markdown: reportMarkdown, ownerId: "ou_owner" },
  ]);
  assert.equal(f.sent.at(-1).receiveId, "dm");
  assert.equal(f.sent.at(-1).receiveIdType, "chat_id");
  assert.equal(f.sent.at(-1).uuid, result.id);
  assert.match(f.sent.at(-1).text, /每周报告/);
  assert.match(f.sent.at(-1).text, /https:\/\/example.feishu.cn\/docx\/doc-1/);
  assert.ok(!f.sent.at(-1).text.includes("增长"));
  assert.ok(f.sent.at(-1).text.length < 200);
});

test("document default keys and explicit logical keys atomically dedupe concurrent deliveries including changed bytes", async (t) => {
  const f = await prepareDocument(t);
  const input = {
    action: "publish-document",
    path: f.path,
    title: "报告",
    deliveryKey: "weekly",
  };
  const [a, b] = await Promise.all([
    f.runtime.agentAction("p1", input),
    f.runtime.agentAction("p1", input),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(f.publications.length, 1);
  await writeFile(f.path, "# Changed\nNew content");
  const changed = await f.runtime.agentAction("p1", input);
  assert.equal(changed.id, a.id);
  assert.equal(changed.duplicate, true);
  assert.equal(changed.contentChanged, true);
  const plain = { ...input, deliveryKey: undefined };
  const [c, d] = await Promise.all([
    f.runtime.agentAction("p1", plain),
    f.runtime.agentAction("p1", plain),
  ]);
  assert.equal(c.id, d.id);
  assert.equal(f.publications.length, 2);
  await f.runtime.incoming("p1", chatEvent("stable-reply", "报告"));
  const replyTo = f.store.snapshot().deliveries.at(-1).id;
  const first = await f.runtime.agentAction("p1", { ...plain, replyTo });
  await writeFile(f.path, "# Changed again");
  const second = await f.runtime.agentAction("p1", { ...plain, replyTo });
  assert.equal(first.id, second.id);
  assert.equal(second.contentChanged, true);
});

test("document keys stay scoped to the pinned recipient and target, and group replies retain their allowlist", async (t) => {
  const f = await prepareDocument(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  const input = {
    action: "publish-document",
    path: f.path,
    title: "报告",
    deliveryKey: "same",
  };
  const owner = await f.runtime.agentAction("p1", input);
  await setChild(f);
  await f.runtime.incoming("p1", {
    ...chatEvent("group-report", "报告", "group"),
    chatType: "group",
    mentionedBot: true,
  });
  const origin = f.store.snapshot().deliveries.at(-1);
  await f.runtime.incoming("p1", chatEvent("switch-back", "/owner", "group"));
  const group = await f.runtime.agentAction("p1", {
    ...input,
    replyTo: origin.id,
  });
  assert.notEqual(group.id, owner.id);
  assert.equal(group.target.id, "child");
  assert.equal(f.sent.at(-1).receiveId, "group");
  await assert.rejects(
    f.runtime.agentAction("p1", {
      ...input,
      replyTo: origin.id,
      chatId: "elsewhere",
    }),
    /目标/,
  );
  await assert.rejects(
    f.runtime.agentAction("p1", { ...input, chatId: "unknown" }),
    /已启用/,
  );
  await f.store.transact((s) => {
    s.projects[0].ownerId = "ou_other";
  });
  const other = await f.runtime.agentAction("p1", input);
  assert.notEqual(other.id, owner.id);
  assert.equal(f.publications.at(-1).ownerId, "ou_other");
});

test("document input rejects unsafe paths, malformed UTF-8, empty and oversized content before publication", async (t) => {
  const f = await prepareDocument(t);
  const input = { action: "publish-document", path: f.path, title: "报告" };
  for (const path of [
    "/etc/passwd",
    join(f.dir, ".cingcing", "connection.json"),
  ])
    await assert.rejects(f.runtime.agentAction("p1", { ...input, path }));
  for (const bytes of [Buffer.from([0xc3, 0x28]), "  \n", "x".repeat(200001)]) {
    await writeFile(f.path, bytes);
    await assert.rejects(
      f.runtime.agentAction("p1", input),
      /UTF-8|200000|不能为空/,
    );
  }
  await writeFile(f.path, reportMarkdown);
  for (const fields of [
    { title: "x".repeat(801) },
    { deliveryKey: "x".repeat(201) },
  ])
    await assert.rejects(f.runtime.agentAction("p1", { ...input, ...fields }));
  assert.equal(f.publications.length, 0);
  const child = await mkdtemp(join(tmpdir(), "cingcing-report-child-"));
  t.after(() => rm(child, { recursive: true, force: true }));
  const path = join(child, "report.md");
  await writeFile(path, reportMarkdown);
  f.runtime.orca.targets = async () => [
    { ...childTarget(), workspacePath: child },
  ];
  const result = await f.runtime.agentAction("p1", { ...input, path });
  assert.equal(result.status, "sent");
});

test("partial cloud creation stays uncertain without leaking upstream errors or retrying after restart", async (t) => {
  const f = await prepareDocument(t);
  let creates = 0;
  f.runtime.connections.get("p1").publishDocument = async () => {
    creates++;
    throw Object.assign(Error("TOKEN secret upstream"), {
      code: "API_999",
      stage: "share",
      documentId: "partial-doc",
      creationAttempted: true,
    });
  };
  const input = {
    action: "publish-document",
    path: f.path,
    title: "报告",
    deliveryKey: "partial",
  };
  const a = await f.runtime.agentAction("p1", input);
  assert.equal(a.status, "uncertain");
  assert.equal(a.errorCode, "API_999");
  assert.equal(a.documentId, "partial-doc");
  assert.equal(a.stage, "share");
  assert.equal(a.creationAttempted, true);
  assert.equal(f.sent.length, 0);
  await f.runtime.recover();
  const b = await f.runtime.agentAction("p1", input);
  assert.equal(b.id, a.id);
  assert.equal(creates, 1);
  assert.ok(!JSON.stringify(f.store.snapshot()).includes("TOKEN secret"));
});

test("ambiguous link sends retain the completed document and never create it again", async (t) => {
  const f = await prepareDocument(t);
  f.runtime.connections.get("p1").sendText = async () => {
    throw Error("upstream token");
  };
  const input = { action: "publish-document", path: f.path, title: "报告" };
  const a = await f.runtime.agentAction("p1", input);
  assert.equal(a.status, "uncertain");
  assert.deepEqual(a.document, documentReceipt);
  await f.runtime.recover();
  assert.equal((await f.runtime.agentAction("p1", input)).id, a.id);
  assert.equal(f.publications.length, 1);
  assert.ok(!JSON.stringify(f.store.snapshot()).includes("upstream token"));
});

test("plain text cloud fallback is disclosed in the short link and queued documents survive file removal", async (t) => {
  const f = await prepareDocument(t);
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 60 });
  f.runtime.connections.get("p1").publishDocument = async () => ({
    ...documentReceipt,
    format: "plain_text",
  });
  const result = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "报告",
  });
  assert.equal(result.status, "queued");
  await rm(f.path);
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 0 });
  await f.runtime.flush();
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === result.id).status,
    "sent",
  );
  assert.match(f.sent.at(-1).text, /纯文本/);
});

async function completeReport(f, origin, text = reportMarkdown) {
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [{ id: "report-final", userText: origin.text, text }],
    }),
  };
  await f.runtime.syncNative();
}

test("explicit document policy publishes native reports, persists across restart, and chat policy preserves chat replies", async (t) => {
  const f = await prepareDocument(t);
  const before = f.sent.length;
  const policy = await f.runtime.agentAction("p1", {
    action: "report-policy",
    mode: "document",
  });
  assert.equal(policy.reportFormat, "document");
  assert.equal(f.sent.length, before);
  assert.equal(f.runtime.project("p1").policy?.reportFormat, undefined);
  await f.runtime.recover();
  assert.equal(f.runtime.project("p1").reportFormat, "document");
  await f.runtime.incoming("p1", chatEvent("auto-doc", "报告"));
  await completeReport(f, f.store.snapshot().deliveries.at(-1));
  assert.equal(f.publications.length, 1);
  assert.equal(f.publications[0].markdown, reportMarkdown);
  assert.ok(!f.sent.at(-1).text.includes("增长"));
  assert.match(f.sent.at(-1).text, /https:/);
  await f.runtime.agentAction("p1", { action: "report-policy", mode: "chat" });
  await f.runtime.incoming("p1", chatEvent("chat-report", "另一个报告"));
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [
        {
          id: "chat-final",
          userText: f.store.snapshot().deliveries.at(-1).text,
          text: reportMarkdown,
        },
      ],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.publications.length, 1);
  assert.match(f.sent.at(-1).text, /增长/);
  await assert.rejects(
    f.runtime.agentAction("p1", { action: "report-policy", mode: "pdf" }),
    /document|chat/,
  );
});

test("explicit uncertain documents suppress native final body and automatic re-publication", async (t) => {
  const f = await prepareDocument(t);
  await f.runtime.agentAction("p1", {
    action: "report-policy",
    mode: "document",
  });
  await f.runtime.incoming("p1", chatEvent("explicit-doc", "报告"));
  const origin = f.store.snapshot().deliveries.at(-1);
  f.runtime.connections.get("p1").sendText = async () => {
    throw Error("ambiguous");
  };
  await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "报告",
    replyTo: origin.id,
  });
  await completeReport(f, origin);
  assert.equal(f.publications.length, 1);
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.replyTo === origin.id).length,
    1,
  );
  assert.equal(f.sent.length, 0);
});

test("Pi receives the plain business input with only scoped transport metadata for messages and decisions", async (t) => {
  const f = await fixture(t);
  await setChild(f, "pi");
  await f.runtime.agentAction("p1", {
    action: "report-policy",
    mode: "document",
  });
  await f.runtime.incoming("p1", {
    ...chatEvent("pi-report", "昨天行情如何"),
    source: "feishu-recovered",
    originalCreatedAt: Date.UTC(2026, 10, 10, 1),
  });
  const origin = f.store.snapshot().deliveries.at(-1);
  assert.equal(f.prompts.at(-1).text, origin.text);
  assert.match(origin.text, /昨天行情如何/);
  assert.match(origin.text, /2026-11-10T01:00:00.000Z/);
  assert.ok(origin.text.includes(origin.id));
  assert.ok(origin.text.includes("/app/cli.mjs"));
  assert.ok(origin.text.includes(join(f.dir, ".cingcing", "connection.json")));
  assert.match(origin.text, /reportFormat.*document/);
  assert.match(origin.text, /publish-document/);
  assert.match(origin.text, /replyTo/);
  assert.ok(!origin.text.includes("项目负责人"));
  assert.ok(!origin.text.includes("用户通过飞书发送的新消息"));
  const result = await f.runtime.agentAction("p1", {
    action: "decide",
    replyTo: origin.id,
    title: "方向",
    context: "背景",
    options: [{ id: "a", label: "方案A" }],
  });
  const decision = f.store.snapshot().decisions.find((d) => d.id === result.id);
  await f.runtime.card("p1", {
    actorId: "ou_owner",
    eventId: "pi-choice",
    chatId: "dm",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: 1,
      choice: "a",
    },
  });
  const answer = f.store.snapshot().deliveries.at(-1);
  assert.ok(answer.text.includes(answer.id));
  assert.match(answer.text, /publish-document/);
  assert.ok(!answer.text.includes("项目负责人"));
});

test("restarting an in-flight document preserves its receipt and suppresses publication and link retries", async (t) => {
  const f = await prepareDocument(t);
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 60 });
  const input = {
    action: "publish-document",
    path: f.path,
    title: "报告",
    deliveryKey: "restart",
  };
  const queued = await f.runtime.agentAction("p1", input);
  await f.store.transact((s) =>
    Object.assign(
      s.messages.find((m) => m.id === queued.id),
      { status: "sending", document: documentReceipt },
    ),
  );
  const restored = new Store(join(f.dir, "state.json"));
  await restored.load();
  f.runtime.store = restored;
  await f.runtime.recover();
  const duplicate = await f.runtime.agentAction("p1", input);
  assert.equal(duplicate.id, queued.id);
  assert.equal(duplicate.status, "uncertain");
  assert.deepEqual(duplicate.document, documentReceipt);
  await f.runtime.flush();
  assert.equal(f.publications.length, 0);
  assert.equal(f.sent.length, 0);
});

test("queued group documents are cancelled after allowlist revocation without creating a cloud document", async (t) => {
  const f = await prepareDocument(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 60 });
  const queued = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "报告",
    chatId: "group",
  });
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = [];
  });
  await f.runtime.agentAction("p1", { action: "policy", snoozeMinutes: 0 });
  await f.runtime.flush();
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === queued.id).status,
    "cancelled",
  );
  assert.equal(f.publications.length, 0);
});

test("native document publication and a later explicit producer publication share the original delivery", async (t) => {
  const f = await prepareDocument(t);
  await f.runtime.agentAction("p1", {
    action: "report-policy",
    mode: "document",
  });
  await f.runtime.incoming("p1", chatEvent("auto-first", "报告"));
  const origin = f.store.snapshot().deliveries.at(-1);
  await completeReport(f, origin);
  const automatic = f.store
    .snapshot()
    .messages.find((m) => m.kind === "document");
  const explicit = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "新标题",
    replyTo: origin.id,
    deliveryKey: "producer",
  });
  assert.equal(explicit.id, automatic.id);
  assert.equal(explicit.contentChanged, true);
  assert.equal(f.publications.length, 1);
});

test("attachment dedupe is atomic, retains uncertainty and isolates recipients and targets", async (t) => {
  const f = await fixture(t);
  const path = join(f.dir, "delivery.pdf");
  await writeFile(path, "report");
  let uploads = 0;
  f.runtime.connections.get("p1").sendFile = async () => {
    uploads++;
    throw Object.assign(Error("ambiguous"), { code: "TIMEOUT" });
  };
  const input = { action: "send-file", path, deliveryKey: "same-logical-file" };
  const [a, b] = await Promise.all([
    f.runtime.agentAction("p1", input),
    f.runtime.agentAction("p1", input),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(uploads, 1);
  assert.equal((await f.runtime.agentAction("p1", input)).status, "uncertain");
  await setChild(f);
  await f.runtime.incoming("p1", chatEvent("child-attachment", "文件"));
  const replyTo = f.store.snapshot().deliveries.at(-1).id;
  const child = await f.runtime.agentAction("p1", { ...input, replyTo });
  assert.notEqual(child.id, a.id);
  await f.store.transact((s) => {
    s.projects[0].ownerId = "ou_second";
  });
  const otherOwner = await f.runtime.agentAction("p1", input);
  assert.notEqual(otherOwner.id, a.id);
  assert.equal(uploads, 3);
});

async function sharingDeniedDocument(
  t,
  { stage = "share", errorCode = "API_99991672", format } = {},
) {
  const f = await prepareDocument(t);
  f.finishes = [];
  const c = f.runtime.connections.get("p1");
  c.publishDocument = async (args) => {
    f.publications.push(args);
    throw Object.assign(Error("upstream secret"), {
      code: errorCode,
      stage,
      documentId: "doc-1",
      creationAttempted: true,
      ...(format ? { format } : {}),
    });
  };
  c.finishDocument = async (args) => {
    f.finishes.push(args);
    return { ...documentReceipt, format: args.format };
  };
  await f.runtime.incoming("p1", chatEvent("resume-request", "报告"));
  f.origin = f.store.snapshot().deliveries.at(-1);
  f.partial = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "报告",
    replyTo: f.origin.id,
  });
  return f;
}

test("explicit resume-document finishes the existing denied document and persists receipt before the original UUID link", async (t) => {
  const f = await sharingDeniedDocument(t);
  assert.equal(f.partial.status, "uncertain");
  const c = f.runtime.connections.get("p1");
  c.sendText = async (args) => {
    const persisted = JSON.parse(
      await readFile(join(f.dir, "state.json"), "utf8"),
    );
    const record = persisted.messages.find((m) => m.id === f.partial.id);
    assert.equal(record.document.documentId, "doc-1");
    assert.equal(record.document.ownerAccess, "granted");
    f.sent.push(args);
    return { messageId: "resumed-link" };
  };
  const [resumed, concurrent] = await Promise.all([
    f.runtime.agentAction("p1", {
      action: "resume-document",
      messageId: f.partial.id,
    }),
    f.runtime.agentAction("p1", {
      action: "resume-document",
      messageId: f.partial.id,
    }),
  ]);
  assert.equal(concurrent.id, f.partial.id);
  assert.equal(concurrent.duplicate, true);
  assert.equal(resumed.id, f.partial.id);
  assert.equal(resumed.status, "sent");
  assert.equal(f.publications.length, 1);
  assert.deepEqual(f.finishes, [
    {
      documentId: "doc-1",
      ownerId: "ou_owner",
      format: "plain_text",
      startStage: "share",
    },
  ]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "dm");
  assert.equal(f.sent[0].uuid, f.partial.id);
  assert.match(f.sent[0].text, /纯文本/);
  assert.ok(!f.sent[0].text.includes("增长"));
  const duplicate = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(duplicate.id, resumed.id);
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.sent.length, 1);
});

test("resume-document preserves known format and resumes metadata without repeating owner sharing", async (t) => {
  const f = await sharingDeniedDocument(t, {
    stage: "metadata",
    format: "rich_text",
  });
  assert.equal(f.partial.format, "rich_text");
  const result = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(result.status, "sent");
  assert.deepEqual(f.finishes, [
    {
      documentId: "doc-1",
      ownerId: "ou_owner",
      format: "rich_text",
      startStage: "metadata",
    },
  ]);
  assert.ok(!f.sent[0].text.includes("纯文本"));
});

test("resume-document rejects ambiguous transport, creation, write, foreign, owner and target changes", async (t) => {
  const f = await sharingDeniedDocument(t);
  const original = f.store
    .snapshot()
    .messages.find((m) => m.id === f.partial.id);
  for (const fields of [
    { errorCode: "TIMEOUT" },
    { errorCode: "TRANSPORT_ERROR" },
    { errorCode: "UNKNOWN" },
    { stage: "write" },
    { stage: "create" },
    { stage: "link" },
    { projectId: "foreign" },
    { ownerId: "ou_other" },
    { status: "sending" },
    { status: "sent" },
    { documentId: "" },
    { creationAttempted: false },
    { kind: "file" },
    { direction: "inbound" },
    { target: { ...original.target, terminalHandle: "rebound" } },
  ]) {
    await f.store.transact((s) =>
      Object.assign(
        s.messages.find((m) => m.id === original.id),
        original,
        fields,
      ),
    );
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "resume-document",
        messageId: original.id,
      }),
      /文档|恢复|目标|owner/,
    );
  }
  assert.equal(f.finishes.length, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(f.sent.length, 0);
});

test("concurrent document resumes claim once and ambiguous completion never repeats on restart", async (t) => {
  const f = await sharingDeniedDocument(t);
  f.runtime.connections.get("p1").finishDocument = async (args) => {
    f.finishes.push(args);
    throw Object.assign(Error("secret"), {
      code: "TIMEOUT",
      stage: "share",
      documentId: "doc-1",
      creationAttempted: true,
      format: "plain_text",
    });
  };
  const input = { action: "resume-document", messageId: f.partial.id };
  const [a, b] = await Promise.all([
    f.runtime.agentAction("p1", input),
    f.runtime.agentAction("p1", input),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.publications.length, 1);
  assert.equal(f.sent.length, 0);
  await f.runtime.recover();
  await f.runtime.flush();
  await f.runtime.agentAction("p1", input);
  assert.equal(f.finishes.length, 1);
});

test("startup quarantines queued manual document resume claims without automatically finishing or linking", async (t) => {
  const f = await sharingDeniedDocument(t);
  f.runtime.unreadyProjects.add("p1");
  const result = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(result.status, "queued");
  const restored = new Store(join(f.dir, "state.json"));
  await restored.load();
  f.runtime.store = restored;
  f.store = restored;
  await f.runtime.recover();
  f.runtime.unreadyProjects.delete("p1");
  await f.runtime.flush();
  const record = f.store.snapshot().messages.find((m) => m.id === f.partial.id);
  assert.equal(record.status, "uncertain");
  assert.equal(f.finishes.length, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(f.sent.length, 0);
  await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(f.finishes.length, 0);
});

test("resume-document refuses a revoked original group before sharing and retains the original target", async (t) => {
  const f = await prepareDocument(t);
  await setChild(f);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  await f.runtime.incoming("p1", {
    ...chatEvent("group-resume", "报告", "group"),
    chatType: "group",
    mentionedBot: true,
  });
  const origin = f.store.snapshot().deliveries.at(-1);
  const c = f.runtime.connections.get("p1");
  c.publishDocument = async () => {
    throw Object.assign(Error("denied"), {
      code: "API_99991672",
      stage: "share",
      documentId: "doc-1",
      creationAttempted: true,
    });
  };
  let finishes = 0;
  c.finishDocument = async () => {
    finishes++;
    return documentReceipt;
  };
  const partial = await f.runtime.agentAction("p1", {
    action: "publish-document",
    path: f.path,
    title: "报告",
    replyTo: origin.id,
  });
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = [];
  });
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "resume-document",
      messageId: partial.id,
    }),
    /群|目标/,
  );
  assert.equal(finishes, 0);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
    s.projects[0].defaultTarget = "owner";
  });
  const resumed = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: partial.id,
  });
  assert.equal(resumed.target.id, "child");
  assert.equal(f.sent.at(-1).receiveId, "group");
  assert.equal(finishes, 1);
});

test("an ambiguous resumed document link retains the receipt and is never sent or finalized again", async (t) => {
  const f = await sharingDeniedDocument(t);
  let links = 0;
  f.runtime.connections.get("p1").sendText = async ({ uuid }) => {
    assert.equal(uuid, f.partial.id);
    links++;
    throw Object.assign(Error("upstream secret"), { code: "TIMEOUT" });
  };
  const input = { action: "resume-document", messageId: f.partial.id };
  const result = await f.runtime.agentAction("p1", input);
  assert.equal(result.status, "uncertain");
  assert.equal(result.stage, "link");
  assert.equal(result.document.documentId, "doc-1");
  await f.runtime.recover();
  await f.runtime.flush();
  const repeated = await f.runtime.agentAction("p1", input);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.document.documentId, "doc-1");
  assert.equal(f.finishes.length, 1);
  assert.equal(links, 1);
  assert.equal(f.publications.length, 1);
});

test("inspect-document is read-only and uses only the saved project document ID and current owner", async (t) => {
  const f = await sharingDeniedDocument(t);
  const before = f.store.snapshot();
  const disk = await readFile(join(f.dir, "state.json"), "utf8");
  const c = f.runtime.connections.get("p1");
  c.inspectDocument = async (args) => {
    assert.deepEqual(args, { documentId: "doc-1", ownerId: "ou_owner" });
    return {
      ownerAccess: { stage: "members", status: "verified", permission: "view" },
      scopes: { stage: "scopes", status: "available", items: [] },
      metadata: {
        stage: "metadata",
        status: "available",
        url: documentReceipt.url,
      },
    };
  };
  const result = await f.runtime.agentAction("p1", {
    action: "inspect-document",
    messageId: f.partial.id,
    documentId: "unrelated-file",
    ownerId: "foreign",
  });
  assert.equal(result.messageId, f.partial.id);
  assert.equal(result.documentId, "doc-1");
  assert.equal(result.ownerAccess.status, "verified");
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(await readFile(join(f.dir, "state.json"), "utf8"), disk);
  assert.equal(f.publications.length, 1);
  assert.equal(f.finishes.length, 0);
  assert.equal(f.sent.length, 0);
});

test("inspect-document rejects foreign project file messages and mismatched owner without any lookup", async (t) => {
  const f = await sharingDeniedDocument(t);
  const original = f.store
    .snapshot()
    .messages.find((m) => m.id === f.partial.id);
  let lookups = 0;
  f.runtime.connections.get("p1").inspectDocument = async () => {
    lookups++;
    return {};
  };
  for (const fields of [
    { projectId: "foreign" },
    { kind: "file" },
    { direction: "inbound" },
    { ownerId: "ou_other" },
    { documentId: "../escape" },
    { documentId: "" },
  ]) {
    await f.store.transact((s) =>
      Object.assign(
        s.messages.find((m) => m.id === original.id),
        original,
        fields,
      ),
    );
    const before = f.store.snapshot();
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "inspect-document",
        messageId: original.id,
      }),
      /文档|owner/,
    );
    assert.deepEqual(f.store.snapshot(), before);
  }
  assert.equal(lookups, 0);
  assert.equal(f.finishes.length, 0);
  assert.equal(f.sent.length, 0);
});

test("inspect-document discards owner evidence if the project owner changes during read-only lookups", async (t) => {
  const f = await sharingDeniedDocument(t);
  let release, entered;
  const started = new Promise((r) => {
    entered = r;
  });
  f.runtime.connections.get("p1").inspectDocument = async () => {
    entered();
    await new Promise((r) => {
      release = r;
    });
    return {
      ownerAccess: { stage: "members", status: "verified", permission: "view" },
    };
  };
  const inspecting = f.runtime.agentAction("p1", {
    action: "inspect-document",
    messageId: f.partial.id,
  });
  await started;
  await f.store.transact((s) => {
    s.projects[0].ownerId = "ou_rebound";
  });
  release();
  await assert.rejects(inspecting, /owner/);
  assert.equal(f.finishes.length, 0);
  assert.equal(f.sent.length, 0);
});

test("document completion reuses newest confirmed same-reply chat link without advancing last contact", async (t) => {
  const f = await sharingDeniedDocument(t);
  const beforeContact = f.runtime.project("p1").lastContactAt;
  await f.store.transact((s) => {
    for (const [id, sentAt] of [
      ["confirmed-newer", 30],
      ["confirmed-older", 20],
    ])
      s.messages.push({
        id,
        projectId: "p1",
        direction: "outbound",
        kind: "message",
        purpose: "reply",
        status: "sent",
        replyTo: f.origin.id,
        chatId: "dm",
        target: f.partial.target,
        text: `报告：${documentReceipt.url}`,
        externalId: "om-" + id,
        sentAt,
        createdAt: sentAt,
      });
  });
  f.runtime.connections.get("p1").finishDocument = async () => ({
    ...documentReceipt,
    ownerAccess: "unverified",
    accessCheckCode: "API_99991672",
  });
  f.runtime.connections.get("p1").sendText = async () => {
    throw Error("duplicate link must not be sent");
  };
  const result = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(result.status, "sent");
  assert.equal(result.document.ownerAccess, "unverified");
  assert.equal(result.linkMessageId, "confirmed-newer");
  assert.equal(result.externalId, "om-confirmed-newer");
  assert.equal(result.sentAt, 30);
  assert.equal(f.runtime.project("p1").lastContactAt, beforeContact);
  assert.equal(f.publications.length, 1);
});

test("document links never reconcile other scopes uncertain sends or URL prefix lookalikes", async (t) => {
  const f = await sharingDeniedDocument(t);
  const base = {
    id: "prior",
    projectId: "p1",
    direction: "outbound",
    kind: "message",
    purpose: "reply",
    status: "sent",
    replyTo: f.origin.id,
    chatId: "dm",
    target: f.partial.target,
    text: documentReceipt.url,
    externalId: "om-prior",
    sentAt: 20,
    createdAt: 20,
  };
  for (const [i, fields] of [
    { chatId: "another-chat" },
    { projectId: "foreign" },
    { status: "uncertain" },
    { target: { ...f.partial.target, terminalHandle: "another-terminal" } },
    { text: documentReceipt.url + ".evil" },
    { text: documentReceipt.url + "/extra" },
    { replyTo: "another-input" },
    { purpose: "progress" },
    { kind: "document" },
    { externalId: null },
    { chatId: "" },
    { ownerId: "other-owner" },
  ].entries())
    await f.store.transact((s) =>
      s.messages.push({ ...base, id: "invalid-" + i, ...fields }),
    );
  const result = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(result.status, "sent");
  assert.equal(result.linkMessageId, undefined);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].uuid, f.partial.id);
});

test("metadata-only resume preserves a stored unverified access result instead of claiming a grant", async (t) => {
  const f = await sharingDeniedDocument(t, { stage: "metadata" });
  await f.store.transact((s) => {
    s.messages.find((m) => m.id === f.partial.id).accessCheckCode =
      "API_99991672";
  });
  f.runtime.connections.get("p1").finishDocument = async (args) => {
    assert.equal(args.accessCheckCode, "API_99991672");
    return {
      ...documentReceipt,
      ownerAccess: "unverified",
      accessCheckCode: args.accessCheckCode,
    };
  };
  const result = await f.runtime.agentAction("p1", {
    action: "resume-document",
    messageId: f.partial.id,
  });
  assert.equal(result.status, "sent");
  assert.equal(result.document.ownerAccess, "unverified");
  assert.equal(result.document.accessCheckCode, "API_99991672");
  assert.equal(f.sent[0].text, `报告\n${documentReceipt.url}`);
});

function recoveryAnchor(p) {
  return {
    version: 1,
    worktreeId: p.worktreeId,
    workspacePath: p.workspacePath,
    harness: p.harness,
    providerId: "provider-original",
    providerKey: "session_id",
    transcriptPath: "/sessions/original.jsonl",
  };
}
async function anchorFixture(t) {
  const f = await fixture(t);
  const anchor = recoveryAnchor(f.runtime.project("p1"));
  f.runtime.native = {
    read: async () => ({ ...nativeSnapshot([]), sessionAnchor: anchor }),
  };
  await f.runtime.syncNative();
  return { ...f, anchor };
}

test("blocked decision feedback requires the saved choice from the original card callback", async (t) => {
  const cases = [
    ["saved", "applied"],
    ["explicit terminal refusal", "applied"],
    ["different actor", "unauthorized", { actorId: "ou_other" }],
    ["other card", "unauthorized", { messageId: "unrelated-card" }],
    ["expired", "expired"],
    ["missing card identity", "applied", { messageId: undefined }],
    [
      "different chat",
      "applied",
      {},
      (d) => {
        d.source.chatId = "other-dm";
      },
    ],
    [
      "different event in delivery",
      "applied",
      {},
      (d) => {
        d.source.eventId = "other-event";
      },
    ],
    [
      "different actor in delivery",
      "applied",
      {},
      (d) => {
        d.source.actorId = "ou_other";
      },
    ],
    [
      "different choice in delivery",
      "applied",
      {},
      (d) => {
        d.source.value.choice = "b";
      },
    ],
    [
      "different target in delivery",
      "applied",
      {},
      (d) => {
        d.target.id = "other";
      },
    ],
    ["unknown send", "applied"],
  ];
  for (const [scenario, status, patch, drift] of cases) {
    await t.test(scenario, async (t) => {
      const f = await anchorFixture(t);
      const opened = await f.runtime.agentAction("p1", {
        action: "decide",
        title: "是否继续",
        context: "请选择",
        options: [
          { id: "a", label: "继续" },
          { id: "b", label: "暂停" },
        ],
      });
      const before = f.store.snapshot();
      const original = before.decisions.find((d) => d.id === opened.id);
      const event = {
        eventId: "decision-callback",
        actorId: "ou_owner",
        chatId: "dm",
        messageId: original.messageId,
        value: {
          projectId: "p1",
          decisionId: original.id,
          version: 1,
          choice: "a",
        },
        ...patch,
      };
      assert.ok(original.messageId);
      if (scenario === "expired")
        f.advance(original.expiresAt - f.runtime.clock());
      f.sent.length = 0;
      const calls = [];
      const updates = [];
      const refusal = scenario === "explicit terminal refusal";
      const receipt = refusal
        ? { status: "blocked", requestId: "original-terminal-request" }
        : {
            status: "blocked",
            errorCode: "terminal_binding_missing",
            error: "test terminal missing",
          };
      f.runtime.connections.get("p1").updateCard = async (update) =>
        updates.push(update.messageId);
      f.runtime.orca.send = async (p, text) => {
        calls.push(p.terminalHandle);
        assert.match(text, /用户决定：是否继续 → a/);
        if (scenario === "unknown send") throw new Error("Transport closed");
        if (drift)
          await f.store.transact((s) =>
            drift(s.deliveries.find((d) => d.kind === "decision")),
          );
        return receipt;
      };

      assert.equal((await f.runtime.card("p1", event)).status, status);
      const saved = f.store.snapshot();
      if (status !== "applied") {
        assert.deepEqual(saved, before);
        assert.deepEqual(calls, []);
        assert.deepEqual(updates, []);
        assert.deepEqual(f.sent, []);
        return;
      }

      const [delivery] = saved.deliveries.filter((d) => d.kind === "decision");
      assert.deepEqual(calls, ["term1"]);
      assert.deepEqual(updates, [original.messageId]);
      const decision = saved.decisions.find((d) => d.id === original.id);
      assert.deepEqual(decision, {
        ...original,
        status: "resolved",
        choice: "a",
        resolvedBy: "ou_owner",
        resolvedAt: f.runtime.clock(),
      });
      assert.deepEqual(
        saved.messages.slice(0, before.messages.length),
        before.messages,
      );
      assert.equal(
        delivery.status,
        scenario === "unknown send" ? "uncertain" : "blocked",
      );
      assert.deepEqual(delivery.sessionAnchor, f.anchor);
      if (scenario === "unknown send") {
        assert.equal(delivery.error, "无法确认消息是否提交。");
        assert.deepEqual(f.sent, []);
      } else {
        for (const key of ["errorCode", "error", "requestId"])
          assert.equal(delivery[key], receipt[key]);
        assert.equal(f.sent.length, 1);
        assert.equal(f.sent[0].receiveId, event.chatId);
        if (scenario === "saved" || refusal) {
          // The saved-choice sentence carries the blocked tag on the wire:
          // the tag sits right after the sentence, at the text's end.
          assert.match(
            f.sent[0].text,
            /选择已保存。通知原负责人会话时受阻，无需再次点击。\n\n【阻塞】$/,
          );
        } else {
          // T26 + P0 R1: the terminal_binding_missing sentence speaks the
          // follow truth and its wire tail is two newlines + 【阻塞】.
          assert.match(
            f.sent[0].text,
            /消息尚未提交：负责人会话已失效，正在查找接手的会话；找到后转交，找不到会另行通知，无需重发。\n\n【阻塞】$/,
          );
        }
      }

      const restored = new Store(join(f.dir, "state.json"));
      await restored.load();
      f.runtime.store = restored;
      assert.equal((await f.runtime.card("p1", event)).status, "duplicate");
      await f.runtime.blockedNotice(f.runtime.project("p1"), delivery);
      await f.runtime.flush();
      assert.equal(f.sent.length, scenario === "unknown send" ? 0 : 1);
      assert.deepEqual(restored.snapshot(), saved);
    });
  }
});

test("native synchronization records provider identity separately from ephemeral terminal handle", async (t) => {
  const f = await anchorFixture(t);
  assert.deepEqual(
    f.runtime.project("p1").nativeSessions?.owner?.anchor,
    f.anchor,
  );
  assert.equal(
    f.runtime.project("p1").nativeSessions.owner.terminalHandle,
    "term1",
  );
});

test("verified terminal restoration retries only definitely unsubmitted anchored messages", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.orca.send = async () => ({
    status: "blocked",
    errorCode: "terminal_binding_missing",
    error: "missing",
  });
  await f.runtime.incoming(
    "p1",
    chatEvent("recover-msg", "recover this original message"),
  );
  const delivery = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "recover-msg");
  assert.deepEqual(delivery.sessionAnchor, f.anchor);
  assert.ok(
    f.sent.some((m) =>
      /消息尚未提交：负责人会话已失效，正在查找接手的会话/.test(m.text ?? ""),
    ),
  );
  await f.store.transact((s) => {
    for (const [id, status, kind] of [
      ["accepted", "input_accepted", "message"],
      ["unknown", "uncertain", "message"],
      ["command", "blocked", "command"],
      ["question", "blocked", "native-answer"],
    ])
      s.deliveries.push({ ...delivery, id, status, kind });
  });
  f.runtime.native.read = async () => {
    throw new Error("old handle missing");
  };
  f.runtime.native.locate = async () => ({
    terminalHandle: "term-restored",
    sessionAnchor: f.anchor,
  });
  await f.runtime.syncNative();
  assert.equal(f.runtime.project("p1").terminalHandle, "term-restored");
  const after = f.store.snapshot().deliveries;
  assert.equal(after.find((d) => d.id === delivery.id).status, "queued");
  assert.equal(
    after.find((d) => d.id === delivery.id).target.terminalHandle,
    "term-restored",
  );
  assert.equal(after.find((d) => d.id === "accepted").status, "input_accepted");
  assert.equal(after.find((d) => d.id === "unknown").status, "uncertain");
  assert.equal(after.find((d) => d.id === "command").status, "blocked");
  assert.equal(after.find((d) => d.id === "question").status, "blocked");
  const received = [];
  f.runtime.orca.send = async (p, text) => {
    received.push({ p, text });
    return { status: "input_accepted" };
  };
  await f.runtime.flush();
  assert.equal(received.length, 1);
  assert.equal(received[0].p.terminalHandle, "term-restored");
  assert.match(received[0].text, /recover this original message/);
});

test("same-provider terminal recovery restores the original message beside a pinned report fault", async (t) => {
  const f = await anchorFixture(t);
  const original = f.runtime.project("p1");
  f.runtime.orca.send = async () => ({
    status: "blocked",
    errorCode: "terminal_binding_missing",
    error: "missing",
  });
  await f.runtime.agentAction("p1", { action: "policy", reportMinutes: 30 });
  f.advance(reportInterval);
  await f.runtime.tick();
  const [fault] = scheduledFollowUps(f.store);
  assert.equal(fault.status, "blocked");
  assert.deepEqual(fault.sessionAnchor, f.anchor);
  assert.equal(fault.errorCode, "terminal_binding_missing");
  const acknowledgement = panelSnapshot(f.store.snapshot()).projects[0]
    .reportFault.acknowledgement;
  await f.runtime.incoming(
    "p1",
    chatEvent("ordinary-before-restore", "original business input"),
  );
  f.runtime.native.locate = async () => ({
    terminalHandle: "restored-same-provider",
    sessionAnchor: f.anchor,
  });
  assert.equal(await f.runtime.recoverNativeBinding(original), true);

  const store = new Store(f.store.file);
  await store.load();
  const saved = store.snapshot();
  assert.equal(saved.projects[0].terminalHandle, "restored-same-provider");
  assert.equal(
    saved.projects[0].nativeSessions.owner.terminalHandle,
    "restored-same-provider",
  );
  assert.deepEqual(saved.projects[0].nativeSessions.owner.anchor, f.anchor);
  assert.deepEqual(saved.deliveries.find((d) => d.id === fault.id), fault);
  const ordinary = saved.deliveries.find(
    (d) => d.source?.messageId === "ordinary-before-restore",
  );
  assert.equal(ordinary.status, "queued");
  assert.equal(ordinary.target.terminalHandle, "restored-same-provider");
  assert.equal(ordinary.restoredFrom, original.terminalHandle);
  assert.equal(panelSnapshot(saved).projects[0].reportFault.acknowledgement, null);
  await assert.rejects(
    f.runtime.acknowledgeDelivery({
      id: fault.id,
      projectId: "p1",
      reportFault: acknowledgement,
    }),
  );

  const resumed = [];
  f.runtime.orca.send = async (p, text) => {
    resumed.push([p.terminalHandle, text]);
    return { status: "input_accepted" };
  };
  await f.runtime.flush();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0][0], "restored-same-provider");
  assert.match(resumed[0][1], /original business input/);
  assert.deepEqual(
    f.store.snapshot().deliveries.find((d) => d.id === fault.id),
    fault,
  );
});

test("missing or mismatched recovery proof cannot move a project binding", async (t) => {
  for (const mode of ["legacy", "mismatch", "ambiguous"]) {
    const f = mode === "legacy" ? await fixture(t) : await anchorFixture(t);
    const anchor = recoveryAnchor(f.runtime.project("p1"));
    f.runtime.native = {
      read: async () => {
        throw new Error("missing");
      },
      locate: async () =>
        mode === "ambiguous"
          ? null
          : {
              terminalHandle: "replacement",
              sessionAnchor: { ...anchor, providerId: "wrong-provider" },
            },
    };
    await f.runtime.syncNative();
    assert.equal(f.runtime.project("p1").terminalHandle, "term1");
  }
});

test("explicit owner rebind clears old restoration evidence", async (t) => {
  const f = await anchorFixture(t);
  await f.runtime.rebind("p1", "intentional-new-session");
  assert.equal(f.runtime.project("p1").nativeSessions?.owner, undefined);
});

test("queued input retains its provider anchor while a target is temporarily unready", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.unreadyProjects.add("p1");
  await f.runtime.incoming(
    "p1",
    chatEvent("pre-submit-recovery", "queued before restoration"),
  );
  const queued = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "pre-submit-recovery");
  assert.deepEqual(queued.sessionAnchor, f.anchor);
  f.runtime.native.read = async () => {
    throw new Error("missing");
  };
  f.runtime.native.locate = async () => ({
    terminalHandle: "term-restored",
    sessionAnchor: f.anchor,
  });
  await f.runtime.syncNative();
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === queued.id).target
      .terminalHandle,
    "term-restored",
  );
});

test("accepted context reset invalidates the previous provider restoration anchor immediately", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await f.runtime.incoming("p1", chatEvent("reset-before-poll", "/new"));
  assert.equal(f.runtime.project("p1").nativeSessions?.owner, undefined);
  await f.runtime.syncNative(); // Provider can still expose pre-reset metadata briefly.
  assert.equal(f.runtime.project("p1").nativeSessions?.owner, undefined);
  let lookedUp = false;
  f.runtime.native.read = async () => {
    throw new Error("terminal disappeared during reset");
  };
  f.runtime.native.locate = async () => {
    lookedUp = true;
    return { terminalHandle: "old-context", sessionAnchor: f.anchor };
  };
  await f.runtime.syncNative();
  assert.equal(lookedUp, false);
  assert.equal(f.runtime.project("p1").terminalHandle, "term1");
});

test("uncertain reset fences recovery until a distinct provider session is verified", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.orca.command = async () => ({ status: "uncertain" });
  await f.runtime.incoming("p1", chatEvent("uncertain-reset", "/new"));
  await f.runtime.syncNative();
  assert.equal(f.runtime.project("p1").nativeSessions?.owner, undefined);
  const fresh = {
    ...f.anchor,
    providerId: "new-context",
    transcriptPath: "/sessions/new-context.jsonl",
  };
  f.runtime.native.read = async () => ({
    ...nativeSnapshot([]),
    sessionAnchor: fresh,
  });
  await f.runtime.syncNative();
  assert.deepEqual(f.runtime.project("p1").nativeSessions.owner.anchor, fresh);
});

test("a successful native read without trustworthy session identity invalidates stale recovery evidence", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.native.read = async () => ({
    ...nativeSnapshot([]),
    identity: "different-runtime-session",
    sessionAnchor: null,
  });
  await f.runtime.syncNative();
  assert.equal(f.runtime.project("p1").nativeSessions?.owner, undefined);
});

test("restoration never requeues a message from a group whose access was revoked", async (t) => {
  const f = await anchorFixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["oc_group"];
  });
  f.runtime.orca.send = async () => ({
    status: "blocked",
    errorCode: "terminal_binding_missing",
  });
  await f.runtime.incoming("p1", {
    ...chatEvent("group-missing", "group work"),
    chatId: "oc_group",
    chatType: "group",
    mentionedBot: true,
  });
  const d = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "group-missing");
  assert.equal(d.status, "blocked");
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = [];
  });
  f.runtime.native.read = async () => {
    throw new Error("missing");
  };
  f.runtime.native.locate = async () => ({
    terminalHandle: "restored",
    sessionAnchor: f.anchor,
  });
  await f.runtime.syncNative();
  assert.equal(
    f.store.snapshot().deliveries.find((x) => x.id === d.id).status,
    "blocked",
  );
});

test("queued provider-bound input cannot silently move to another context on the same terminal", async (t) => {
  const f = await anchorFixture(t);
  f.runtime.unreadyProjects.add("p1");
  await f.runtime.incoming(
    "p1",
    chatEvent("old-context-work", "old context only"),
  );
  f.runtime.native.read = async () => ({
    ...nativeSnapshot([]),
    sessionAnchor: { ...f.anchor, providerId: "another-context" },
  });
  await f.runtime.syncNative();
  f.runtime.unreadyProjects.delete("p1");
  const before = f.prompts.length;
  await f.runtime.flush();
  assert.equal(f.prompts.length, before);
  assert.equal(
    f.store
      .snapshot()
      .deliveries.find((d) => d.source?.messageId === "old-context-work")
      .errorCode,
    "provider_session_changed",
  );
});

test("group authorization is rechecked after restoration and before dispatch", async (t) => {
  const f = await anchorFixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["oc_group"];
  });
  f.runtime.orca.send = async () => ({
    status: "blocked",
    errorCode: "terminal_binding_missing",
  });
  await f.runtime.incoming("p1", {
    ...chatEvent("revoked-after-restore", "group work"),
    chatId: "oc_group",
    chatType: "group",
    mentionedBot: true,
  });
  f.runtime.native.read = async () => {
    throw new Error("missing");
  };
  f.runtime.native.locate = async () => ({
    terminalHandle: "restored",
    sessionAnchor: f.anchor,
  });
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = [];
  });
  let sends = 0;
  f.runtime.orca.send = async () => {
    sends++;
    return { status: "input_accepted" };
  };
  await f.runtime.flush();
  assert.equal(sends, 0);
  assert.equal(
    f.store
      .snapshot()
      .deliveries.find((d) => d.source?.messageId === "revoked-after-restore")
      .errorCode,
    "group_authorization_revoked",
  );
});

test("enabled context journaling gates delivery until durable admission is acknowledged", async (t) => {
  const f = await fixture(t);
  let available = false;
  const recorded = [];
  f.runtime.contextJournal = {
    supports: () => true,
    record: async (p, d) => {
      if (!available) throw new Error("journal offline");
      recorded.push(d.id);
      return { messageId: "canonical", taskId: "task" };
    },
  };
  const before = f.prompts.length;
  await f.runtime.incoming(
    "p1",
    chatEvent("durable-before-send", "journal me"),
  );
  const d = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "durable-before-send");
  assert.equal(d.status, "queued");
  assert.equal(f.prompts.length, before);
  available = true;
  await f.runtime.flush();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(
    f.store.snapshot().deliveries.find((x) => x.id === d.id).contextRecord
      .messageId,
    "canonical",
  );
  await f.runtime.flush();
  assert.equal(f.prompts.length, before + 1);
  assert.deepEqual(recorded, [d.id]);
});

test("permanent context text rejection blocks once instead of retrying as a transient outage", async (t) => {
  const f = await fixture(t);
  let records = 0;
  f.runtime.contextJournal = {
    supports: () => true,
    record: async () => {
      records++;
      const e = new Error("invalid");
      e.code = "context_input_invalid";
      throw e;
    },
  };
  const before = f.prompts.length;
  await f.runtime.incoming("p1", chatEvent("invalid-ledger-text", "a\0b"));
  const d = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "invalid-ledger-text");
  assert.equal(d.status, "blocked");
  assert.equal(d.errorCode, "context_input_invalid");
  await f.runtime.flush();
  assert.equal(records, 1);
  assert.equal(f.prompts.length, before);
});

test("historical native finals require source occurrence and completion timestamps for every provider", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming(
    "p1",
    chatEvent("history-origin", "历史原始输入", "chat-a"),
  );
  const origin = f.store.snapshot().deliveries.at(-1);
  const valid = {
    id: "historical",
    historical: true,
    userId: "provider-user",
    text: "Historical result",
    userText: origin.text,
    userTimestamp: origin.startedAt,
    timestamp: origin.startedAt + 100,
  };
  let candidate;
  f.runtime.native = {
    read: async () => ({ ...nativeSnapshot([]), completions: [candidate] }),
  };
  for (const patch of [
    { userId: undefined },
    { userTimestamp: undefined },
    { timestamp: undefined },
    { timestamp: origin.startedAt - 1 },
    { userTimestamp: origin.updatedAt + 5000 },
  ]) {
    candidate = { ...valid, ...patch };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 0, JSON.stringify(patch));
  }
  candidate = valid;
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "chat-a");
});

for (const harness of ["pi", "codex"]) {
  test(`${harness} adapter and runtime deliver finished A to its original chat once after B starts`, async (t) => {
    const f = await fixture(t);
    await setChild(f, harness);
    await f.runtime.incoming(
      "p1",
      chatEvent("before-b", "第一轮请求", "chat-a"),
    );
    const a = f.store.snapshot().deliveries.at(-1);
    f.advance(10000);
    await f.runtime.incoming(
      "p1",
      chatEvent("start-b", "第二轮请求", "chat-b"),
    );
    const b = f.store.snapshot().deliveries.at(-1);
    const path = join(f.dir, "provider-session.jsonl");
    const line = (type, payload, timestamp) => ({ type, payload, timestamp });
    const piMessage = (id, parentId, role, content, timestamp, stopReason) => ({
      type: "message",
      id,
      parentId,
      timestamp,
      message: { role, content, stopReason },
    });
    const rows =
      harness === "pi"
        ? [
            {
              type: "session",
              version: 3,
              id: "provider-bound",
              cwd: "/child",
            },
            piMessage("u-a", null, "user", a.text, a.startedAt),
            piMessage(
              "a-a",
              "u-a",
              "assistant",
              [{ type: "text", text: "第一轮完成" }],
              a.startedAt + 100,
              "stop",
            ),
            piMessage("u-b", "a-a", "user", b.text, b.startedAt),
            piMessage(
              "a-b",
              "u-b",
              "assistant",
              [{ type: "text", text: "第二轮进行中" }],
              b.startedAt + 100,
              "toolUse",
            ),
          ]
        : [
            line(
              "session_meta",
              {
                id: "provider-bound",
                session_id: "provider-bound",
                cwd: "/child",
                cli_version: "0.167.0",
                source: "cli",
              },
              a.startedAt,
            ),
            line(
              "event_msg",
              { type: "task_started", turn_id: "a" },
              a.startedAt,
            ),
            line("turn_context", { turn_id: "a", cwd: "/child" }, a.startedAt),
            line(
              "event_msg",
              { type: "user_message", message: a.text },
              a.startedAt,
            ),
            line(
              "response_item",
              {
                type: "message",
                role: "assistant",
                phase: "final_answer",
                content: [{ type: "output_text", text: "第一轮完成" }],
              },
              a.startedAt + 100,
            ),
            line(
              "event_msg",
              {
                type: "task_complete",
                turn_id: "a",
                last_agent_message: "第一轮完成",
              },
              a.startedAt + 101,
            ),
            line(
              "event_msg",
              { type: "task_started", turn_id: "b" },
              b.startedAt,
            ),
            line("turn_context", { turn_id: "b", cwd: "/child" }, b.startedAt),
            line(
              "event_msg",
              { type: "user_message", message: b.text },
              b.startedAt,
            ),
            line(
              "response_item",
              {
                type: "message",
                role: "assistant",
                phase: "commentary",
                content: [{ type: "output_text", text: "第二轮进行中" }],
              },
              b.startedAt + 100,
            ),
          ];
    const save = () =>
      writeFile(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await save();
    const adapter = new NativeSessionAdapter({
      call: async (method, params) => {
        if (method === "session.tabs.list") {
          assert.equal(params.worktree, "id:r::/child");
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: "r::/child",
              tabs: [
                {
                  type: "terminal",
                  terminal: "child",
                  ptyId: "fake-pty",
                  incarnationId: "fake-inc",
                  parentTabId: "tab",
                  leafId: "leaf",
                  status: "ready",
                  agentStatus: {
                    terminalHandle: "child",
                    worktreeId: "r::/child",
                    paneKey: "tab:leaf",
                    agentType: harness,
                    state: "working",
                    updatedAt: b.startedAt,
                    providerSession: {
                      id: "provider-bound",
                      key: "session_id",
                      cwd: "/child",
                      transcriptPath: path,
                    },
                  },
                },
              ],
            },
          };
        }
        assert.equal(method, "nativeChat.readSession");
        assert.equal(params.transcriptPath, path);
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            lifecycle: { state: "working", turnId: "b" },
            messages: [
              {
                id: "u-b",
                role: "user",
                source: "transcript",
                transcriptOrder: 1,
                timestamp: b.startedAt,
                blocks: [{ type: "text", text: b.text }],
              },
            ],
          },
        };
      },
    });
    const native = {
      read: async (p) =>
        p.targetId === "child" ? adapter.read(p) : nativeSnapshot([]),
    };
    f.runtime.native = native;
    await f.runtime.syncNative();
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].receiveId, "chat-a");
    assert.match(f.sent[0].text, /第一轮完成/);
    assert.equal(f.store.snapshot().messages.at(-1).replyTo, a.id);
    await f.runtime.close();
    const restarted = new Runtime({
      store: new Store(f.store.file),
      secrets: f.runtime.secrets,
      orca: f.runtime.orca,
      connectionFactory: f.runtime.connectionFactory,
      clock: f.runtime.clock,
      cliPath: f.runtime.cliPath,
      native,
    });
    t.after(() => restarted.close());
    restarted.endpoint = "http://127.0.0.1:12345";
    await restarted.store.load();
    await restarted.start();
    await restarted.syncNative();
    assert.equal(f.sent.length, 1);
  });
}

test("historical final correlation preserves project, exact target, input, unique occurrence and reset privacy fences", async (t) => {
  const f = await fixture(t);
  await setChild(f);
  await f.runtime.incoming(
    "p1",
    chatEvent("historical-private", "项目输入", "chat-a"),
  );
  const origin = f.store.snapshot().deliveries.at(-1);
  let completion = {
    id: "history-privacy",
    historical: true,
    userId: "provider-user",
    userText: origin.text,
    text: "Private final",
    userTimestamp: origin.startedAt,
    timestamp: origin.startedAt + 100,
  };
  f.runtime.native = {
    read: async (p) => ({
      ...nativeSnapshot([]),
      identity: p.terminalHandle,
      completions: p.targetId === "child" ? [completion] : [],
    }),
  };
  for (const patch of [
    { userText: "Ordinary unrelated desktop input" },
    { userText: origin.text + " different exact input" },
    { userTimestamp: origin.updatedAt + 5000 },
  ]) {
    completion = { ...completion, ...patch };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 0);
    completion = {
      ...completion,
      userText: origin.text,
      userTimestamp: origin.startedAt,
    };
  }
  for (const patch of [
    { projectId: "foreign-project" },
    { target: { ...origin.target, id: "other-target" } },
    { target: { ...origin.target, terminalHandle: "other-terminal" } },
    { target: { ...origin.target, workspacePath: "/private-other-workspace" } },
    { target: { ...origin.target, harness: "claude" } },
    { contextReset: true },
    { status: "uncertain" },
  ]) {
    await f.store.transact((s) =>
      Object.assign(
        s.deliveries.find((d) => d.id === origin.id),
        patch,
      ),
    );
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 0, JSON.stringify(patch));
    await f.store.transact((s) => {
      const index = s.deliveries.findIndex((d) => d.id === origin.id);
      s.deliveries[index] = structuredClone(origin);
    });
  }
  await f.store.transact((s) =>
    s.deliveries.push({
      ...structuredClone(origin),
      id: "ambiguous-occurrence",
    }),
  );
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 0);
  await f.store.transact((s) => {
    s.deliveries = s.deliveries.filter((d) => d.id !== "ambiguous-occurrence");
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "chat-a");
});

async function nativeFaultFixture(t, harness = "codex") {
  const f = await fixture(t);
  const target = harness === "pi" ? await setChild(f, "pi") : null;
  const p = f.runtime.targetProject(f.runtime.project("p1"), target);
  const anchor = {
    version: 1,
    worktreeId: p.worktreeId,
    workspacePath: p.workspacePath,
    harness: p.harness,
    providerId: "fake-fault-provider",
    providerKey: "session_id",
    transcriptPath: join(f.dir, "fake-provider.jsonl"),
  };
  await f.store.transact((s) => {
    s.projects[0].nativeSessions = {
      [p.targetId ?? "owner"]: { anchor, terminalHandle: p.terminalHandle },
    };
  });
  await f.runtime.incoming(
    "p1",
    chatEvent("fault-origin", "请完成原任务", "original-chat"),
  );
  const origin = f.store.snapshot().deliveries.at(-1);
  const failure = {
    id: "fake-failure-occurrence",
    category: "provider_error",
    userText: origin.text,
    userId: "fake-provider-input",
    userTimestamp: origin.startedAt,
    timestamp: origin.startedAt + 100,
    detail: "token=PRIVATE error decoding response body",
  };
  let snapshot = {
    ...nativeSnapshot([]),
    sessionAnchor: anchor,
    failures: [failure],
  };
  f.runtime.native = {
    read: async (current) =>
      f.runtime.sameTarget(p, current)
        ? structuredClone(snapshot)
        : nativeSnapshot([]),
  };
  return {
    ...f,
    bound: p,
    anchor,
    origin,
    failure,
    setSnapshot: (next) => {
      snapshot = next;
    },
  };
}

test("proven native failure alerts only the original unanswered delivery once and does not suppress its later final", async (t) => {
  const f = await nativeFaultFixture(t);
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "original-chat");
  assert.match(f.sent[0].text, /提供方错误/);
  assert.ok(f.sent[0].text.endsWith("【阻塞】"));
  const alert = f.store.snapshot().messages.at(-1);
  assert.equal(alert.kind, "native-alert");
  assert.equal(alert.replyTo, f.origin.id);
  assert.equal(alert.nativeAlert.category, "provider_error");
  assert.equal(JSON.stringify(f.store.snapshot()).includes("PRIVATE"), false);
  assert.equal(f.store.snapshot().deliveries.at(-1).status, "input_accepted");
  f.setSnapshot({
    ...nativeSnapshot([]),
    sessionAnchor: f.anchor,
    failures: [],
    completions: [
      {
        id: "later-manual-final",
        historical: true,
        userId: "fake-provider-input",
        userText: f.origin.text,
        userTimestamp: f.origin.startedAt,
        timestamp: f.origin.startedAt + 200,
        text: "手动继续后已完成",
      },
    ],
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].text, "手动继续后已完成\n\n【IDLE】");
});

test("uncertain failure alert sends are never automatically retried", async (t) => {
  const f = await nativeFaultFixture(t);
  let attempts = 0;
  f.runtime.connections.get("p1").sendText = async () => {
    attempts++;
    throw new Error("PRIVATE response body");
  };
  await f.runtime.syncNative();
  assert.equal(attempts, 1);
  assert.equal(f.store.snapshot().messages.at(-1).status, "uncertain");
  await f.runtime.syncNative();
  await f.runtime.flush();
  await f.runtime.recover();
  await f.runtime.syncNative();
  assert.equal(attempts, 1);
  assert.equal(JSON.stringify(f.store.snapshot()).includes("PRIVATE"), false);
});

test("native read loss gives a deduplicated monitoring notice only for an anchored unanswered task", async (t) => {
  const f = await nativeFaultFixture(t);
  f.runtime.native.read = async () => {
    throw new Error("PRIVATE unavailable transcript");
  };
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /暂时无法读取/);
  assert.ok(f.sent[0].text.endsWith("【阻塞】"));
  assert.doesNotMatch(f.sent[0].text, /提供方错误|PRIVATE/);
  assert.equal(
    f.store.snapshot().messages.at(-1).nativeAlert.category,
    "monitoring_unavailable",
  );
});

test("native failure notices reject old desktop, foreign, ambiguous, unanchored and reset inputs", async (t) => {
  const f = await nativeFaultFixture(t);
  for (const patch of [
    { userText: "unrelated desktop error" },
    { userTimestamp: f.origin.updatedAt + 5000 },
    { userId: undefined },
    { timestamp: undefined },
    { timestamp: f.origin.startedAt - 1 },
  ]) {
    f.setSnapshot({
      ...nativeSnapshot([]),
      sessionAnchor: f.anchor,
      failures: [{ ...f.failure, ...patch }],
    });
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 0);
  }
  f.setSnapshot({
    ...nativeSnapshot([]),
    sessionAnchor: f.anchor,
    failures: [f.failure],
  });
  for (const patch of [
    { projectId: "another-project" },
    { contextReset: true },
    { status: "uncertain" },
    { sessionAnchor: { ...f.anchor, providerId: "other-provider" } },
    { target: { ...f.origin.target, terminalHandle: "other-terminal" } },
    { target: { ...f.origin.target, harness: "claude" } },
    { source: { ...f.origin.source, actorId: "old-owner" } },
    {
      source: {
        ...f.origin.source,
        chatType: "group",
        chatId: "revoked-group",
      },
    },
  ]) {
    await f.store.transact((s) =>
      Object.assign(
        s.deliveries.find((d) => d.id === f.origin.id),
        patch,
      ),
    );
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 0, JSON.stringify(patch));
    await f.store.transact((s) => {
      const index = s.deliveries.findIndex((d) => d.id === f.origin.id);
      s.deliveries[index] = structuredClone(f.origin);
    });
  }
  await f.store.transact((s) => {
    delete s.deliveries.at(-1).sessionAnchor;
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 0);
  await f.store.transact((s) => {
    s.deliveries[s.deliveries.length - 1] = structuredClone(f.origin);
    s.deliveries.push({
      ...structuredClone(f.origin),
      id: "ambiguous-fault-input",
    });
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 0);
  await f.store.transact((s) => {
    s.deliveries = s.deliveries.filter((d) => d.id !== "ambiguous-fault-input");
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
});

test("multiple failure occurrences for one delivery are coalesced and a fresh Runtime cannot resend", async (t) => {
  const f = await nativeFaultFixture(t);
  await f.runtime.syncNative();
  f.setSnapshot({
    ...nativeSnapshot([]),
    sessionAnchor: f.anchor,
    failures: [{ ...f.failure, id: "second-fault-occurrence" }],
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  await f.runtime.close();
  const restarted = new Runtime({
    store: new Store(f.store.file),
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    clock: f.runtime.clock,
    cliPath: f.runtime.cliPath,
    native: f.runtime.native,
  });
  t.after(() => restarted.close());
  restarted.endpoint = "http://127.0.0.1:12345";
  await restarted.store.load();
  await restarted.start();
  await restarted.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(
    restarted.store
      .snapshot()
      .events.filter((e) => e.category === "provider_error").length,
    2,
  );
});

for (const reason of ["answered", "reset", "rebound", "owner-changed"]) {
  test(`queued native failure alert is cancelled when ${reason}`, async (t) => {
    const f = await nativeFaultFixture(t);
    const connection = f.runtime.connections.get("p1");
    f.runtime.connections.delete("p1");
    await f.runtime.syncNative();
    const alert = f.store.snapshot().messages.at(-1);
    assert.equal(alert.status, "queued");
    await f.store.transact((s) => {
      if (reason === "answered")
        s.messages.push({
          id: "explicit-answer",
          projectId: "p1",
          direction: "outbound",
          kind: "message",
          replyTo: f.origin.id,
          text: "已经回复",
          status: "uncertain",
        });
      if (reason === "reset")
        s.deliveries.find((d) => d.id === f.origin.id).contextReset = true;
      if (reason === "rebound")
        s.projects[0].nativeSessions.owner.anchor.providerId = "new-provider";
      if (reason === "owner-changed") s.projects[0].ownerId = "new-owner";
    });
    f.runtime.connections.set("p1", connection);
    await f.runtime.flush();
    assert.equal(f.sent.length, 0);
    assert.equal(
      f.store.snapshot().messages.find((m) => m.id === alert.id).status,
      "cancelled",
    );
  });
}

test("native monitoring loss ignores unanchored, already answered and bootstrap-only work", async (t) => {
  for (const mode of ["unanchored", "answered", "bootstrap-only"]) {
    await t.test(mode, async (t) => {
      const f = await nativeFaultFixture(t);
      await f.store.transact((s) => {
        if (mode === "unanchored") delete s.deliveries.at(-1).sessionAnchor;
        if (mode === "answered")
          s.messages.push({
            id: "already-sent",
            projectId: "p1",
            direction: "outbound",
            kind: "message",
            replyTo: f.origin.id,
            text: "已经回复",
            status: "sent",
          });
        if (mode === "bootstrap-only")
          s.deliveries = s.deliveries.filter((d) => d.kind === "bootstrap");
      });
      f.runtime.native.read = async () => {
        throw new Error("PRIVATE");
      };
      await f.runtime.syncNative();
      assert.equal(f.sent.length, 0);
    });
  }
});

test("an older failed native read cannot alert after a newer successful read", async (t) => {
  const f = await nativeFaultFixture(t);
  let rejectRead;
  f.runtime.native.read = () =>
    new Promise((resolve, reject) => {
      rejectRead = reject;
    });
  const stale = f.runtime.syncNative();
  await new Promise((resolve) => setImmediate(resolve));
  f.runtime.native.read = async () => ({
    ...nativeSnapshot([]),
    sessionAnchor: f.anchor,
    failures: [],
  });
  await f.runtime.syncNative();
  rejectRead(new Error("PRIVATE stale read"));
  await stale;
  assert.equal(f.sent.length, 0);
  assert.equal(f.runtime.project("p1").nativeStatus, "connected");
});

for (const harness of ["codex", "pi"]) {
  test(`${harness} structured provider fault reaches only its real original runtime delivery`, async (t) => {
    const f = await nativeFaultFixture(t, harness);
    const p = f.bound,
      at = f.origin.startedAt;
    const line = (type, payload, timestamp = at) => ({
      type,
      payload,
      timestamp,
    });
    const rows =
      harness === "codex"
        ? [
            line("session_meta", {
              id: f.anchor.providerId,
              session_id: f.anchor.providerId,
              cwd: p.workspacePath,
              cli_version: "0.167.0",
              source: "cli",
            }),
            line("event_msg", { type: "task_started", turn_id: "fault-turn" }),
            line("turn_context", {
              turn_id: "fault-turn",
              cwd: p.workspacePath,
            }),
            line("event_msg", { type: "user_message", message: f.origin.text }),
            line(
              "event_msg",
              { type: "error", message: "PRIVATE decoding failure" },
              at + 90,
            ),
            line(
              "event_msg",
              {
                type: "task_complete",
                turn_id: "fault-turn",
                last_agent_message: null,
                error: {
                  message: "PRIVATE error decoding response body token=secret",
                  codex_error_info: {
                    response_stream_disconnected: { http_status_code: null },
                  },
                },
              },
              at + 100,
            ),
          ]
        : [
            {
              type: "session",
              version: 3,
              id: f.anchor.providerId,
              cwd: p.workspacePath,
            },
            {
              type: "message",
              id: "input",
              parentId: null,
              timestamp: at,
              message: { role: "user", content: f.origin.text },
            },
            {
              type: "message",
              id: "fault",
              parentId: "input",
              timestamp: at + 100,
              message: {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "PRIVATE decoding failure",
              },
            },
          ];
    await writeFile(
      f.anchor.transcriptPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const adapter = new NativeSessionAdapter({
      call: async (method) => {
        if (method === "session.tabs.list")
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: p.worktreeId,
              tabs: [
                {
                  type: "terminal",
                  terminal: p.terminalHandle,
                  ptyId: "fake-pty",
                  incarnationId: "fake-incarnation",
                  status: "ready",
                  parentTabId: "tab",
                  leafId: "leaf",
                  agentStatus: {
                    terminalHandle: p.terminalHandle,
                    worktreeId: p.worktreeId,
                    paneKey: "tab:leaf",
                    agentType: harness,
                    state: "done",
                    updatedAt: at + 100,
                    mainAgent: {
                      state: "done",
                      outcome: "failure",
                      stateStartedAt: at + 100,
                    },
                    providerSession: {
                      id: f.anchor.providerId,
                      key: f.anchor.providerKey,
                      transcriptPath: f.anchor.transcriptPath,
                      cwd: p.workspacePath,
                    },
                  },
                },
              ],
            },
          };
        assert.equal(method, "nativeChat.readSession");
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            messages: [
              {
                id: "input",
                role: "user",
                timestamp: at,
                source: "transcript",
                transcriptOrder: 0,
                blocks: [{ type: "text", text: f.origin.text }],
              },
            ],
          },
        };
      },
    });
    f.runtime.native = {
      read: async (current) =>
        f.runtime.sameTarget(p, current)
          ? adapter.read(current)
          : nativeSnapshot([]),
    };
    const before = f.prompts.length;
    await f.runtime.syncNative();
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].receiveId, "original-chat");
    assert.match(f.sent[0].text, /提供方错误/);
    assert.equal(f.store.snapshot().messages.at(-1).replyTo, f.origin.id);
    assert.equal(JSON.stringify(f.store.snapshot()).includes("PRIVATE"), false);
    assert.equal(
      f.prompts.length,
      before,
      "fault must never trigger an automatic Agent prompt",
    );
  });
}

test("proven failed current turn alerts instead of forwarding its partial final", async (t) => {
  const f = await nativeFaultFixture(t),
    p = f.bound,
    at = f.origin.startedAt;
  const line = (type, payload, timestamp = at) => ({
    type,
    payload,
    timestamp,
  });
  const partial = "fake partial result from failed turn";
  const rows = [
    line("session_meta", {
      id: f.anchor.providerId,
      session_id: f.anchor.providerId,
      cwd: p.workspacePath,
      cli_version: "0.167.0",
      source: "cli",
    }),
    line("event_msg", { type: "task_started", turn_id: "failed-turn" }),
    line("turn_context", { turn_id: "failed-turn", cwd: p.workspacePath }),
    line("event_msg", { type: "user_message", message: f.origin.text }),
    line(
      "response_item",
      {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: partial }],
      },
      at + 50,
    ),
    line(
      "event_msg",
      {
        type: "task_complete",
        turn_id: "failed-turn",
        last_agent_message: partial,
        error: { message: "fake terminal error", codex_error_info: "other" },
      },
      at + 100,
    ),
  ];
  await writeFile(
    f.anchor.transcriptPath,
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  let currentOrigin = f.origin,
    currentText = partial,
    currentTurn = "failed-turn";
  const adapter = new NativeSessionAdapter({
    call: async (method) => {
      if (method === "session.tabs.list")
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            worktree: p.worktreeId,
            tabs: [
              {
                type: "terminal",
                terminal: p.terminalHandle,
                ptyId: "fake-pty",
                incarnationId: "fake-inc",
                status: "ready",
                parentTabId: "tab",
                leafId: "leaf",
                agentStatus: {
                  terminalHandle: p.terminalHandle,
                  worktreeId: p.worktreeId,
                  paneKey: "tab:leaf",
                  agentType: "codex",
                  state: "done",
                  updatedAt: currentOrigin.startedAt + 100,
                  lastCompletedAssistantMessage: currentText,
                  providerSession: {
                    id: f.anchor.providerId,
                    key: f.anchor.providerKey,
                    transcriptPath: f.anchor.transcriptPath,
                    cwd: p.workspacePath,
                  },
                },
              },
            ],
          },
        };
      return {
        ok: true,
        _meta: { runtimeId: "fake-runtime" },
        result: {
          hasMore: false,
          lifecycle: { state: "completed", turnId: currentTurn },
          messages: [
            {
              id: "input",
              role: "user",
              timestamp: currentOrigin.startedAt,
              source: "transcript",
              transcriptOrder: 0,
              blocks: [{ type: "text", text: currentOrigin.text }],
            },
            {
              id: "partial",
              role: "assistant",
              timestamp: currentOrigin.startedAt + 50,
              source: "transcript",
              transcriptOrder: 1,
              blocks: [{ type: "text", text: currentText }],
            },
          ],
        },
      };
    },
  });
  const snapshot = await adapter.read(p);
  assert.equal(snapshot.failures.length, 1);
  f.runtime.native = {
    read: async (current) =>
      f.runtime.sameTarget(p, current)
        ? adapter.read(current)
        : nativeSnapshot([]),
  };
  const promptsBefore = f.prompts.length;
  await f.runtime.syncNative();
  assert.equal(f.prompts.length, promptsBefore);
  assert.equal(f.sent.length, 1);
  assert.match(
    f.sent[0].text,
    /提供方错误/,
    "proven failure was replaced by a partial-final success reply",
  );
  f.advance(10000);
  await f.runtime.incoming(
    "p1",
    chatEvent("after-fault", "new request after fault", "original-chat"),
  );
  currentOrigin = f.store.snapshot().deliveries.at(-1);
  currentText = "fake later successful final";
  currentTurn = "success-turn";
  const later = currentOrigin.startedAt;
  rows.push(
    line("event_msg", { type: "task_started", turn_id: currentTurn }, later),
    line("turn_context", { turn_id: currentTurn, cwd: p.workspacePath }, later),
    line(
      "event_msg",
      { type: "user_message", message: currentOrigin.text },
      later,
    ),
    line(
      "response_item",
      {
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: [{ type: "output_text", text: currentText }],
      },
      later + 50,
    ),
    line(
      "event_msg",
      {
        type: "task_complete",
        turn_id: currentTurn,
        last_agent_message: currentText,
      },
      later + 100,
    ),
  );
  await writeFile(
    f.anchor.transcriptPath,
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].text, currentText + "\n\n【IDLE】");
  assert.equal(f.store.snapshot().messages.at(-1).replyTo, currentOrigin.id);
});

for (const legacy of [false, true]) {
  test(
    "queued native alerts honor group revocation: " +
      (legacy ? "legacy missing chatType" : "explicit group"),
    async (t) => {
      const f = await nativeFaultFixture(t);
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = ["legacy-group"];
        const d = s.deliveries.find((d) => d.id === f.origin.id);
        d.kind = "decision";
        d.source.chatId = "legacy-group";
        d.source.value = {
          projectId: "p1",
          decisionId: "legacy-decision",
          version: 1,
          choice: "a",
        };
        if (legacy) delete d.source.chatType;
        else d.source.chatType = "group";
        s.decisions.push({
          id: "legacy-decision",
          projectId: "p1",
          chatId: "legacy-group",
          status: "resolved",
          version: 1,
          choice: "a",
        });
      });
      const connection = f.runtime.connections.get("p1");
      f.runtime.connections.delete("p1");
      await f.runtime.syncNative();
      const alert = f.store.snapshot().messages.at(-1);
      assert.equal(alert.kind, "native-alert");
      assert.equal(alert.status, "queued");
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = [];
      });
      f.runtime.connections.set("p1", connection);
      await f.runtime.flush();
      assert.equal(
        f.sent.length,
        0,
        "native failure alert leaked to a revoked legacy group",
      );
      assert.equal(
        f.store.snapshot().messages.find((m) => m.id === alert.id).status,
        "cancelled",
      );
    },
  );
}

test("native alerts require explicit or decision-bound private chat evidence", async (t) => {
  for (const mode of [
    "p2p",
    "decision-p2p",
    "unknown",
    "foreign-decision",
    "mismatched-chat",
    "invalid-type",
  ]) {
    await t.test(mode, async (t) => {
      const f = await nativeFaultFixture(t);
      await f.store.transact((s) => {
        const d = s.deliveries.find((d) => d.id === f.origin.id);
        if (mode !== "p2p") delete d.source.chatType;
        if (mode === "invalid-type") d.source.chatType = "future-type";
        if (
          ["decision-p2p", "foreign-decision", "mismatched-chat"].includes(mode)
        ) {
          d.kind = "decision";
          d.source.value = { decisionId: "private-decision" };
          s.decisions.push({
            id: "private-decision",
            projectId: mode === "foreign-decision" ? "other-project" : "p1",
            chatId:
              mode === "mismatched-chat" ? "another-chat" : d.source.chatId,
            chatType: "p2p",
            status: "resolved",
          });
        }
      });
      await f.runtime.syncNative();
      const allowed = ["p2p", "decision-p2p"].includes(mode);
      assert.equal(f.sent.length, allowed ? 1 : 0);
      assert.equal(
        f.store.snapshot().messages.filter((m) => m.kind === "native-alert")
          .length,
        allowed ? 1 : 0,
      );
    });
  }
});

for (const shift of [0, 1, 50, 100, 101]) {
  test(`failed occurrence cannot be exonerated by host input offset ${shift}`, async (t) => {
    const f = await nativeFaultFixture(t),
      p = f.bound,
      at = f.origin.startedAt;
    const line = (type, payload, timestamp = at) => ({
      type,
      payload,
      timestamp,
    });
    const partial = "fake partial result from failed turn";
    const rows = [
      line("session_meta", {
        id: f.anchor.providerId,
        session_id: f.anchor.providerId,
        cwd: p.workspacePath,
        cli_version: "0.167.0",
        source: "cli",
      }),
      line("event_msg", { type: "task_started", turn_id: "failed-turn" }),
      line("turn_context", { turn_id: "failed-turn", cwd: p.workspacePath }),
      line("event_msg", { type: "user_message", message: f.origin.text }),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: f.origin.text }],
        },
        at + 1,
      ),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: partial }],
        },
        at + 50,
      ),
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "failed-turn",
          last_agent_message: partial,
          error: { message: "fake terminal error", codex_error_info: "other" },
        },
        at + 100,
      ),
    ];
    await writeFile(
      f.anchor.transcriptPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const adapter = new NativeSessionAdapter({
      call: async (method) => {
        if (method === "session.tabs.list")
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: p.worktreeId,
              tabs: [
                {
                  type: "terminal",
                  terminal: p.terminalHandle,
                  ptyId: "fake-pty",
                  incarnationId: "fake-inc",
                  status: "ready",
                  parentTabId: "tab",
                  leafId: "leaf",
                  agentStatus: {
                    terminalHandle: p.terminalHandle,
                    worktreeId: p.worktreeId,
                    paneKey: "tab:leaf",
                    agentType: "codex",
                    state: "done",
                    updatedAt: at + 100,
                    lastCompletedAssistantMessage: partial,
                    providerSession: {
                      id: f.anchor.providerId,
                      key: f.anchor.providerKey,
                      transcriptPath: f.anchor.transcriptPath,
                      cwd: p.workspacePath,
                    },
                  },
                },
              ],
            },
          };
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            lifecycle: { state: "completed", turnId: "different-latest-turn" },
            messages: [
              {
                id: "input",
                role: "user",
                timestamp: at + shift,
                source: "transcript",
                transcriptOrder: 0,
                blocks: [{ type: "text", text: f.origin.text }],
              },
              {
                id: "partial",
                role: "assistant",
                timestamp: at + 50,
                source: "transcript",
                transcriptOrder: 1,
                blocks: [{ type: "text", text: partial }],
              },
            ],
          },
        };
      },
    });
    const snapshot = await adapter.read(p);
    assert.equal(snapshot.failures.length, 1);
    f.runtime.native = {
      read: async (current) =>
        f.runtime.sameTarget(p, current)
          ? adapter.read(current)
          : nativeSnapshot([]),
    };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.match(
      f.sent[0].text,
      /提供方错误/,
      "proven failure was replaced by a partial-final success reply",
    );
  });
}

for (const shift of [101]) {
  test(`REVIEW failed turn physical records with nonmonotonic terminal timestamp ${shift}`, async (t) => {
    const f = await nativeFaultFixture(t),
      p = f.bound,
      at = f.origin.startedAt;
    const line = (type, payload, timestamp = at) => ({
      type,
      payload,
      timestamp,
    });
    const partial = "fake partial result from failed turn";
    const rows = [
      line("session_meta", {
        id: f.anchor.providerId,
        session_id: f.anchor.providerId,
        cwd: p.workspacePath,
        cli_version: "0.167.0",
        source: "cli",
      }),
      line("event_msg", { type: "task_started", turn_id: "failed-turn" }),
      line("turn_context", { turn_id: "failed-turn", cwd: p.workspacePath }),
      line("event_msg", { type: "user_message", message: f.origin.text }),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: f.origin.text }],
        },
        at + 101,
      ),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: partial }],
        },
        at + 150,
      ),
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "failed-turn",
          last_agent_message: partial,
          error: { message: "fake terminal error", codex_error_info: "other" },
        },
        at + 100,
      ),
    ];
    await writeFile(
      f.anchor.transcriptPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const adapter = new NativeSessionAdapter({
      call: async (method) => {
        if (method === "session.tabs.list")
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: p.worktreeId,
              tabs: [
                {
                  type: "terminal",
                  terminal: p.terminalHandle,
                  ptyId: "fake-pty",
                  incarnationId: "fake-inc",
                  status: "ready",
                  parentTabId: "tab",
                  leafId: "leaf",
                  agentStatus: {
                    terminalHandle: p.terminalHandle,
                    worktreeId: p.worktreeId,
                    paneKey: "tab:leaf",
                    agentType: "codex",
                    state: "done",
                    updatedAt: at + 100,
                    lastCompletedAssistantMessage: partial,
                    providerSession: {
                      id: f.anchor.providerId,
                      key: f.anchor.providerKey,
                      transcriptPath: f.anchor.transcriptPath,
                      cwd: p.workspacePath,
                    },
                  },
                },
              ],
            },
          };
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            lifecycle: { state: "completed", turnId: "different-latest-turn" },
            messages: [
              {
                id: "input",
                role: "user",
                timestamp: at + shift,
                source: "transcript",
                transcriptOrder: 0,
                blocks: [{ type: "text", text: f.origin.text }],
              },
              {
                id: "partial",
                role: "assistant",
                timestamp: at + 150,
                source: "transcript",
                transcriptOrder: 1,
                blocks: [{ type: "text", text: partial }],
              },
            ],
          },
        };
      },
    });
    const snapshot = await adapter.read(p);
    assert.equal(snapshot.failures.length, 1);
    f.runtime.native = {
      read: async (current) =>
        f.runtime.sameTarget(p, current)
          ? adapter.read(current)
          : nativeSnapshot([]),
    };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.match(
      f.sent[0].text,
      /提供方错误/,
      "proven failure was replaced by a partial-final success reply",
    );
  });
}

for (const shift of [101]) {
  test(`late same-turn representations after terminal failure ${shift}`, async (t) => {
    const f = await nativeFaultFixture(t),
      p = f.bound,
      at = f.origin.startedAt;
    const line = (type, payload, timestamp = at) => ({
      type,
      payload,
      timestamp,
    });
    const partial = "fake partial result from failed turn";
    const rows = [
      line("session_meta", {
        id: f.anchor.providerId,
        session_id: f.anchor.providerId,
        cwd: p.workspacePath,
        cli_version: "0.167.0",
        source: "cli",
      }),
      line("event_msg", { type: "task_started", turn_id: "failed-turn" }),
      line("turn_context", { turn_id: "failed-turn", cwd: p.workspacePath }),
      line("event_msg", { type: "user_message", message: f.origin.text }),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: f.origin.text }],
        },
        at + 101,
      ),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: partial }],
        },
        at + 150,
      ),
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "failed-turn",
          last_agent_message: partial,
          error: { message: "fake terminal error", codex_error_info: "other" },
        },
        at + 100,
      ),
    ];
    rows.splice(4, 0, rows.pop()); // Error completes the only turn; later representations do not start another.
    await writeFile(
      f.anchor.transcriptPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const adapter = new NativeSessionAdapter({
      call: async (method) => {
        if (method === "session.tabs.list")
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: p.worktreeId,
              tabs: [
                {
                  type: "terminal",
                  terminal: p.terminalHandle,
                  ptyId: "fake-pty",
                  incarnationId: "fake-inc",
                  status: "ready",
                  parentTabId: "tab",
                  leafId: "leaf",
                  agentStatus: {
                    terminalHandle: p.terminalHandle,
                    worktreeId: p.worktreeId,
                    paneKey: "tab:leaf",
                    agentType: "codex",
                    state: "done",
                    updatedAt: at + 100,
                    lastCompletedAssistantMessage: partial,
                    providerSession: {
                      id: f.anchor.providerId,
                      key: f.anchor.providerKey,
                      transcriptPath: f.anchor.transcriptPath,
                      cwd: p.workspacePath,
                    },
                  },
                },
              ],
            },
          };
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            lifecycle: { state: "completed", turnId: "different-latest-turn" },
            messages: [
              {
                id: "input",
                role: "user",
                timestamp: at + shift,
                source: "transcript",
                transcriptOrder: 0,
                blocks: [{ type: "text", text: f.origin.text }],
              },
              {
                id: "partial",
                role: "assistant",
                timestamp: at + 150,
                source: "transcript",
                transcriptOrder: 1,
                blocks: [{ type: "text", text: partial }],
              },
            ],
          },
        };
      },
    });
    const snapshot = await adapter.read(p);
    assert.equal(snapshot.failures.length, 1);
    f.runtime.native = {
      read: async (current) =>
        f.runtime.sameTarget(p, current)
          ? adapter.read(current)
          : nativeSnapshot([]),
    };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.match(
      f.sent[0].text,
      /提供方错误/,
      "proven failure was replaced by a partial-final success reply",
    );
  });
}

const blockedMediaEvent = (messageId = "media", chatType = "p2p") => ({
  actorId: "ou_owner",
  senderType: "user",
  source: "feishu",
  eventId: "event-" + messageId,
  messageId,
  chatId: chatType === "group" ? "group" : "dm",
  chatType,
  messageType: "post",
  mentionedBot: chatType === "group",
  mentions: [],
  parts: [
    { type: "text", text: "/clear PRIVATE_CAPTION" },
    { type: "image", index: 0 },
  ],
});

test("media admission persists only sanitized unsupported state and notifies once without slash or agent submission", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  const event = blockedMediaEvent();
  assert.equal((await f.runtime.incoming("p1", event)).status, "unsupported");
  assert.equal(
    (await f.runtime.incoming("p1", { ...event, eventId: "retry" })).status,
    "duplicate",
  );
  assert.equal(f.prompts.length, before);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "dm");
  assert.match(f.sent[0].text, /【阻塞】$/);
  assert.equal(f.sent[0].text.startsWith("【阻塞】"), false);
  assert.equal(f.sent[0].text.match(/【阻塞】/g)?.length, 1);
  assert.match(f.sent[0].text, /未.*投递|不会.*投递|未提交/);
  const s = f.store.snapshot(),
    record = s.messages.find((m) => m.kind === "inbound-media");
  assert.equal(record.status, "unsupported");
  assert.equal(record.mediaSummary.imageCount, 1);
  assert.deepEqual(record.mediaSummary.partTypes, ["text", "image"]);
  assert.ok(!JSON.stringify(s).includes("PRIVATE_CAPTION"));
  assert.equal(s.deliveries.filter((d) => d.kind === "message").length, 0);
  assert.equal(s.decisions.length, 0);
  const history = await f.runtime.agentAction("p1", { action: "history" });
  assert.ok(!JSON.stringify(history).includes("PRIVATE_CAPTION"));
});

test("media owner/active/group authorization is checked before state changes", async (t) => {
  const f = await fixture(t);
  const before = f.store.snapshot();
  for (const event of [
    { ...blockedMediaEvent(), actorId: "other" },
    blockedMediaEvent("group", "group"),
    { ...blockedMediaEvent(), chatType: "unknown" },
    { ...blockedMediaEvent(), raw: { image_key: "SECRET_RESOURCE_KEY" } },
  ])
    assert.equal((await f.runtime.incoming("p1", event)).status, "ignored");
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(f.sent.length, 0);
});

test("queued authorization changes prevent media admission and slash execution", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  let release;
  const blocker = f.runtime.serial(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const revoke = f.runtime.serial(() =>
    f.store.transact((s) => {
      s.projects[0].allowedChatIds = [];
    }),
  );
  const before = f.prompts.length;
  const result = f.runtime.incoming("p1", blockedMediaEvent("queued", "group"));
  release();
  await Promise.all([blocker, revoke]);
  assert.equal((await result).status, "ignored");
  assert.equal(f.prompts.length, before);
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.store.snapshot().messages.some((m) => m.kind === "inbound-media"),
    false,
  );
});

for (const chatType of ["p2p", "group"]) {
  test(`${chatType} pending media notice survives restart once and is never submitted to Agent`, async (t) => {
    const f = await fixture(t);
    const before = f.prompts.length;
    await f.store.transact((s) => {
      s.projects[0].allowedChatIds = ["group"];
    });
    const connection = f.runtime.connections.get("p1");
    f.runtime.connections.delete("p1");
    const event = blockedMediaEvent("restart", chatType);
    await f.runtime.incoming("p1", event);
    assert.equal(f.sent.length, 0);
    await f.runtime.recover();
    f.runtime.connections.set("p1", connection);
    await f.runtime.flush();
    await f.runtime.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].receiveId, event.chatId);
    assert.equal(f.prompts.length, before);
    assert.equal((await f.runtime.incoming("p1", event)).status, "duplicate");
    assert.equal(f.sent.length, 1);
  });
}

for (const change of ["group-revoked", "owner-changed"]) {
  test(`delayed media notice is cancelled after ${change} without rerouting`, async (t) => {
    const f = await fixture(t);
    const before = f.prompts.length;
    await f.store.transact((s) => {
      s.projects[0].allowedChatIds = ["group"];
    });
    const connection = f.runtime.connections.get("p1");
    f.runtime.connections.delete("p1");
    await f.runtime.incoming("p1", blockedMediaEvent("revoked", "group"));
    await f.store.transact((s) => {
      if (change === "group-revoked") s.projects[0].allowedChatIds = [];
      else s.projects[0].ownerId = "other";
    });
    f.runtime.connections.set("p1", connection);
    await f.runtime.flush();
    assert.equal(f.sent.length, 0);
    assert.equal(f.prompts.length, before);
    assert.equal(
      f.store.snapshot().messages.find((m) => m.inboundMediaId).status,
      "cancelled",
    );
  });
}

test("parser-to-runtime media integration never exposes resource keys or rich content to state, snapshot, history or prompt", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  const event = parseFeishuInbound(
    {
      event_id: "e-integration",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "m-integration",
        chat_id: "dm",
        chat_type: "p2p",
        message_type: "post",
        content: JSON.stringify({
          title: "PRIVATE_TITLE",
          content: [
            [
              { tag: "text", text: "/clear PRIVATE_CAPTION" },
              { tag: "img", image_key: "SECRET_RESOURCE_KEY" },
            ],
          ],
        }),
      },
    },
    "bot",
  );
  const results = await Promise.all([
    f.runtime.incoming("p1", event),
    f.runtime.incoming("p1", event),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    "duplicate",
    "unsupported",
  ]);
  assert.equal(f.prompts.length, before);
  assert.equal(f.sent.length, 1);
  const saved = f.store.snapshot();
  const reloaded = new Store(f.store.file);
  await reloaded.load();
  for (const view of [
    saved,
    reloaded.snapshot(),
    panelSnapshot(saved),
    await f.runtime.agentAction("p1", { action: "history" }),
    f.runtime.context(f.runtime.project("p1")),
  ]) {
    const serialized = JSON.stringify(view);
    for (const secret of [
      "PRIVATE_TITLE",
      "PRIVATE_CAPTION",
      "SECRET_RESOURCE_KEY",
    ])
      assert.ok(!serialized.includes(secret));
  }
  assert.equal(
    panelSnapshot(saved).messages.find((m) => m.kind === "inbound-media")
      .mediaSummary.imageCount,
    1,
  );
  await f.runtime.incoming("p1", {
    actorId: "ou_owner",
    messageId: "followup",
    chatId: "dm",
    chatType: "p2p",
    text: "normal followup",
  });
  assert.equal(f.prompts.length, before + 1);
  assert.ok(!f.prompts.at(-1).text.includes("PRIVATE_CAPTION"));
});

test("media notice rechecks revocation after the asynchronous sending claim", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  const change = f.runtime.change.bind(f.runtime);
  let revoked = false;
  f.runtime.change = async (fn) => {
    const result = await change(fn);
    if (
      !revoked &&
      f.store
        .snapshot()
        .messages.some((m) => m.inboundMediaId && m.status === "sending")
    ) {
      revoked = true;
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = [];
      });
    }
    return result;
  };
  await f.runtime.incoming("p1", blockedMediaEvent("claim", "group"));
  assert.equal(revoked, true);
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.inboundMediaId).status,
    "cancelled",
  );
});

test("orphaned media notices are cancelled rather than guessed or sent to owner", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) =>
    s.messages.push({
      id: "orphan",
      projectId: "p1",
      kind: "message",
      direction: "outbound",
      purpose: "reply",
      status: "queued",
      text: "safe",
      inboundMediaId: "missing",
      ownerId: "ou_owner",
      chatId: "dm",
      ownerChat: true,
    }),
  );
  await f.runtime.flush();
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === "orphan").status,
    "cancelled",
  );
});

test("media canonical metadata is revalidated inside the admission transaction", async (t) => {
  const f = await fixture(t);
  let release;
  const blocker = f.runtime.serial(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const event = blockedMediaEvent("mutated");
  const accepted = f.runtime.incoming("p1", event);
  event.parentId = { image_key: "SECRET_RESOURCE_KEY" };
  release();
  await blocker;
  assert.equal((await accepted).status, "ignored");
  assert.equal(f.sent.length, 0);
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes("SECRET_RESOURCE_KEY"),
  );
});

test("image-only parser output is observed without requiring text or creating a delivery", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  const event = parseFeishuInbound(
    {
      event_id: "image-only",
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "image-only",
        chat_id: "dm",
        chat_type: "p2p",
        message_type: "image",
        content: '{"image_key":"SECRET_RESOURCE_KEY"}',
      },
    },
    "bot",
  );
  assert.equal((await f.runtime.incoming("p1", event)).status, "unsupported");
  assert.equal(f.prompts.length, before);
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.kind === "inbound-media")
      .mediaSummary.imageCount,
    1,
  );
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes("SECRET_RESOURCE_KEY"),
  );
});

test("paused projects and allowed groups without native mention do not admit media", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  let before = f.store.snapshot();
  assert.equal(
    (
      await f.runtime.incoming("p1", {
        ...blockedMediaEvent("no-mention", "group"),
        mentionedBot: false,
      })
    ).status,
    "ignored",
  );
  assert.deepEqual(f.store.snapshot(), before);
  await f.store.transact((s) => {
    s.projects[0].status = "paused";
  });
  before = f.store.snapshot();
  assert.equal(
    (await f.runtime.incoming("p1", blockedMediaEvent("paused"))).status,
    "ignored",
  );
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(f.sent.length, 0);
});

test("uncertain media notice attempts are not replayed after recovery or duplicate events", async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  f.runtime.connections.get("p1").sendText = async () => {
    attempts++;
    throw new Error("PRIVATE_TRANSPORT_ERROR");
  };
  const event = blockedMediaEvent("uncertain");
  await f.runtime.incoming("p1", event);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.inboundMediaId).status,
    "uncertain",
  );
  await f.runtime.recover();
  await f.runtime.flush();
  assert.equal((await f.runtime.incoming("p1", event)).status, "duplicate");
  assert.equal(attempts, 1);
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes("PRIVATE_TRANSPORT_ERROR"),
  );
});

for (const chatType of ["p2p", "group"]) {
  test(`${chatType} future post payload produces one sanitized observation and original-chat notice only after authorization`, async (t) => {
    const f = await fixture(t);
    const before = f.prompts.length;
    const make = (actorId = "ou_owner", mentioned = true) =>
      parseFeishuInbound(
        {
          event_id: "future-event",
          sender: { sender_type: "user", sender_id: { open_id: actorId } },
          message: {
            message_id: "future-message",
            chat_id: chatType === "group" ? "group" : "dm",
            chat_type: chatType,
            message_type: "post",
            mentions: mentioned ? [{ id: { open_id: "bot" } }] : [],
            content: JSON.stringify({
              content: [
                [
                  { tag: "text", text: "/clear PRIVATE_CAPTION" },
                  {
                    tag: "future_media",
                    resource_key: "FAKE_RESOURCE_KEY",
                    url: "https://invalid.example/PRIVATE_URL",
                    payload: { caption: "PRIVATE_RAW" },
                  },
                ],
              ],
            }),
          },
        },
        "bot",
      );
    let state = f.store.snapshot();
    assert.equal(
      (await f.runtime.incoming("p1", make("other"))).status,
      "ignored",
    );
    assert.deepEqual(f.store.snapshot(), state);
    if (chatType === "group") {
      assert.equal((await f.runtime.incoming("p1", make())).status, "ignored");
      assert.deepEqual(f.store.snapshot(), state);
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = ["group"];
      });
      state = f.store.snapshot();
      assert.equal(
        (await f.runtime.incoming("p1", make("ou_owner", false))).status,
        "ignored",
      );
      assert.deepEqual(f.store.snapshot(), state);
    }
    assert.equal(
      (await f.runtime.incoming("p1", make())).status,
      "unsupported",
    );
    assert.equal((await f.runtime.incoming("p1", make())).status, "duplicate");
    const saved = f.store.snapshot();
    const records = saved.messages.filter((m) => m.kind === "inbound-media");
    assert.equal(records.length, 1);
    assert.equal(records[0].mediaSummary.unsupportedCount, 1);
    assert.deepEqual(records[0].mediaSummary.partTypes, ["text", "unknown"]);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].receiveId, chatType === "group" ? "group" : "dm");
    assert.match(f.sent[0].text, /【阻塞】$/);
    assert.equal(f.prompts.length, before);
    assert.equal(
      saved.deliveries.filter((d) => d.kind === "message").length,
      0,
    );
    assert.equal(saved.decisions.length, 0);
    for (const view of [
      saved,
      panelSnapshot(saved),
      await f.runtime.agentAction("p1", { action: "history" }),
      f.runtime.context(f.runtime.project("p1")),
      f.sent,
    ])
      for (const secret of [
        "PRIVATE_CAPTION",
        "FAKE_RESOURCE_KEY",
        "PRIVATE_URL",
        "PRIVATE_RAW",
        "future_media",
      ])
        assert.ok(!JSON.stringify(view).includes(secret));
  });
}

for (const [shift, restart] of [
  [101, false],
  [101, true],
]) {
  test(`previously proven failure survives temporary raw-history unavailability ${shift}, restart ${restart}`, async (t) => {
    const f = await nativeFaultFixture(t),
      p = f.bound,
      at = f.origin.startedAt;
    const line = (type, payload, timestamp = at) => ({
      type,
      payload,
      timestamp,
    });
    const partial = "fake partial result from failed turn";
    const rows = [
      line("session_meta", {
        id: f.anchor.providerId,
        session_id: f.anchor.providerId,
        cwd: p.workspacePath,
        cli_version: "0.167.0",
        source: "cli",
      }),
      line("event_msg", { type: "task_started", turn_id: "failed-turn" }),
      line("turn_context", { turn_id: "failed-turn", cwd: p.workspacePath }),
      line("event_msg", { type: "user_message", message: f.origin.text }),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: f.origin.text }],
        },
        at + 101,
      ),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: partial }],
        },
        at + 150,
      ),
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "failed-turn",
          last_agent_message: partial,
          error: { message: "fake terminal error", codex_error_info: "other" },
        },
        at + 100,
      ),
    ];
    rows.splice(4, 0, rows.pop()); // Error completes the only turn; later representations do not start another.
    await writeFile(
      f.anchor.transcriptPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const adapter = new NativeSessionAdapter({
      call: async (method) => {
        if (method === "session.tabs.list")
          return {
            ok: true,
            _meta: { runtimeId: "fake-runtime" },
            result: {
              worktree: p.worktreeId,
              tabs: [
                {
                  type: "terminal",
                  terminal: p.terminalHandle,
                  ptyId: "fake-pty",
                  incarnationId: "fake-inc",
                  status: "ready",
                  parentTabId: "tab",
                  leafId: "leaf",
                  agentStatus: {
                    terminalHandle: p.terminalHandle,
                    worktreeId: p.worktreeId,
                    paneKey: "tab:leaf",
                    agentType: "codex",
                    state: "done",
                    updatedAt: at + 100,
                    lastCompletedAssistantMessage: partial,
                    providerSession: {
                      id: f.anchor.providerId,
                      key: f.anchor.providerKey,
                      transcriptPath: f.anchor.transcriptPath,
                      cwd: p.workspacePath,
                    },
                  },
                },
              ],
            },
          };
        return {
          ok: true,
          _meta: { runtimeId: "fake-runtime" },
          result: {
            hasMore: false,
            lifecycle: { state: "completed", turnId: "different-latest-turn" },
            messages: [
              {
                id: "input",
                role: "user",
                timestamp: at + shift,
                source: "transcript",
                transcriptOrder: 0,
                blocks: [{ type: "text", text: f.origin.text }],
              },
              {
                id: "partial",
                role: "assistant",
                timestamp: at + 150,
                source: "transcript",
                transcriptOrder: 1,
                blocks: [{ type: "text", text: partial }],
              },
            ],
          },
        };
      },
    });
    const snapshot = await adapter.read(p);
    assert.equal(snapshot.failures.length, 1);
    f.runtime.native = {
      read: async (current) =>
        f.runtime.sameTarget(p, current)
          ? adapter.read(current)
          : nativeSnapshot([]),
    };
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    await writeFile(f.anchor.transcriptPath, '{"unfinished":', { flag: "a" });
    if (restart) {
      const previous = f.runtime;
      const transport = previous.connections.get(p.id);
      await previous.close();
      f.store = new Store(join(f.dir, "state.json"));
      await f.store.load();
      f.runtime = new Runtime({
        store: f.store,
        secrets: previous.secrets,
        orca: previous.orca,
        native: previous.native,
        clock: previous.clock,
        cliPath: previous.cliPath,
        connectionFactory: previous.connectionFactory,
      });
      f.runtime.connections.set(p.id, transport);
    }
    assert.deepEqual(
      f.store.snapshot().deliveries.find((d) => d.id === f.origin.id)
        .nativeFailureEvidence.sessionAnchor,
      f.anchor,
    );
    await f.runtime.syncNative();
    assert.equal(
      f.sent.length,
      1,
      "known failed partial was forwarded after raw history became unavailable",
    );
    assert.match(
      f.sent[0].text,
      /提供方错误/,
      "proven failure was replaced by a partial-final success reply",
    );
  });
}

test("correlated failure evidence takes priority over a simultaneous weak completion", async (t) => {
  const f = await nativeFaultFixture(t);
  f.setSnapshot({
    ...nativeSnapshot([]),
    sessionAnchor: f.anchor,
    failures: [f.failure],
    completions: [
      {
        id: "weak-conflicting-final",
        userId: f.failure.userId,
        userText: f.failure.userText,
        userTimestamp: f.failure.userTimestamp,
        timestamp: f.failure.timestamp,
        text: "fake weak result from failed input",
      },
    ],
  });
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /提供方错误/);
  assert.ok(
    f.store.snapshot().deliveries.find((d) => d.id === f.origin.id)
      .nativeFailureEvidence,
  );
});

test("runtime close fences queued and future writes while draining admitted storage", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const admitted = f.store.transact(async (s) => {
    entered();
    await gate;
    s.events.push({ id: "admitted-owned-write" });
  });
  await started;
  const queued = f.runtime.change((s) =>
    s.events.push({ id: "stale-queued-write" }),
  );
  queued.catch(() => {});
  const closing = f.runtime.close();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await admitted;
  await closing;
  await assert.rejects(queued, /writer is closed/);
  assert.ok(
    f.store.snapshot().events.some((e) => e.id === "admitted-owned-write"),
  );
  assert.equal(
    f.store.snapshot().events.some((e) => e.id === "stale-queued-write"),
    false,
  );
  const replacement = new Store(f.store.file);
  await replacement.load();
  await replacement.transact((s) =>
    s.events.push({ id: "replacement-owned-write" }),
  );
  await assert.rejects(
    f.runtime.change((s) => s.events.push({ id: "late-old-writer" })),
    /writer is closed/,
  );
  const disk = JSON.parse(await readFile(f.store.file, "utf8"));
  assert.ok(disk.events.some((e) => e.id === "replacement-owned-write"));
  assert.equal(
    disk.events.some((e) => e.id === "late-old-writer"),
    false,
  );
});

for (const boundary of ["teardown", "secret", "factory", "connect"])
  test(`replacement ${boundary} failure invalidates connected evidence and can recover without replay`, async (t) => {
    const f = await fixture(t);
    const runtime = f.runtime;
    const old = runtime.connections.get("p1");
    const factory = runtime.connectionFactory;
    const get = runtime.secrets.get;
    const deliveries = f.store.snapshot().deliveries;
    let disposed = false;
    if (boundary === "teardown")
      old.close = async () => {
        throw Error("FAKE_TEARDOWN");
      };
    if (boundary === "secret")
      runtime.secrets.get = async () => {
        throw Error("FAKE_SECRET");
      };
    runtime.connectionFactory = () => {
      if (boundary === "factory") throw Error("FAKE_FACTORY");
      return {
        connect: async () => {
          if (boundary === "connect") throw Error("FAKE_CONNECT");
        },
        close: async () => {
          disposed = true;
        },
      };
    };
    await assert.rejects(runtime.connect("p1"), /FAKE_/);
    assert.equal(runtime.project("p1").connectionStatus, "error");
    assert.ok(runtime.project("p1").lastError);
    assert.equal(runtime.connections.has("p1"), false);
    if (boundary === "connect") assert.equal(disposed, true);
    runtime.secrets.get = get;
    old.close = async () => {};
    runtime.connectionFactory = factory;
    await runtime.connect("p1");
    assert.equal(runtime.project("p1").connectionStatus, "connected");
    assert.equal(runtime.project("p1").lastError, null);
    assert.deepEqual(f.store.snapshot().deliveries, deliveries);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.sent.length, 0);
  });

test("replacement fences old health before asynchronous teardown and waits for actual readiness", async (t) => {
  const f = await fixture(t);
  let callbacks;
  f.runtime.connectionFactory = (opts) => {
    callbacks = opts;
    return { connect: async () => {}, close: async () => {} };
  };
  await f.runtime.connect("p1");
  const oldCallbacks = callbacks;
  let release, entered;
  const gate = new Promise((r) => {
    release = r;
  });
  const started = new Promise((r) => {
    entered = r;
  });
  f.runtime.connections.get("p1").close = async () => {
    entered();
    await gate;
  };
  const reconnect = f.runtime.connect("p1");
  await started;
  try {
    await oldCallbacks.onHealth({ status: "connected" });
    assert.equal(f.runtime.project("p1").connectionStatus, "reconnecting");
    assert.equal(f.runtime.connections.has("p1"), false);
  } finally {
    release();
  }
  await reconnect;
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
});

test("replacement ignores premature readiness callbacks and close fences late readiness", async (t) => {
  const f = await fixture(t);
  let callbacks, entered, release;
  const started = new Promise((r) => {
    entered = r;
  });
  const gate = new Promise((r) => {
    release = r;
  });
  let closes = 0;
  f.runtime.connectionFactory = (opts) => {
    callbacks = opts;
    return {
      connect: async () => {
        entered();
        await gate;
      },
      close: async () => {
        closes++;
      },
    };
  };
  const deliveries = f.store.snapshot().deliveries;
  const reconnect = f.runtime.connect("p1");
  const settled = assert.rejects(reconnect);
  await started;
  await callbacks.onHealth({ status: "connected" });
  assert.equal(f.runtime.project("p1").connectionStatus, "reconnecting");
  await f.runtime.close();
  const saved = await readFile(f.store.file, "utf8");
  release();
  await settled;
  await new Promise((r) => setImmediate(r));
  await callbacks.onHealth({ status: "connected" });
  await callbacks.onError();
  assert.equal(await readFile(f.store.file, "utf8"), saved);
  assert.equal(f.runtime.connections.size, 0);
  assert.equal(f.runtime.connecting.size, 0);
  assert.ok(closes >= 2);
  assert.deepEqual(f.store.snapshot().deliveries, deliveries);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.sent.length, 0);
});

test("close owns the retired transport while replacement invalidation is queued", async (t) => {
  const f = await fixture(t);
  let closes = 0,
    entered,
    release;
  const started = new Promise((r) => {
    entered = r;
  });
  const gate = new Promise((r) => {
    release = r;
  });
  f.runtime.connections.get("p1").close = async () => {
    closes++;
  };
  const transact = f.store.transact.bind(f.store);
  let held = false;
  f.store.transact = (fn) =>
    transact(async (s) => {
      if (!held) {
        held = true;
        entered();
        await gate;
      }
      return fn(s);
    });
  const reconnect = f.runtime.connect("p1");
  const rejected = assert.rejects(reconnect);
  await started;
  const closing = f.runtime.close();
  release();
  await Promise.all([closing, rejected]);
  assert.ok(closes > 0, "retired transport must remain owned until disposed");
  assert.equal(f.runtime.connections.size, 0);
  assert.equal(f.runtime.connecting.size, 0);
  assert.equal(f.prompts.length, 1);
});

for (const failures of [1, 2])
  test(`failed retired-transport close retains cleanup ownership across ${failures} failure(s)`, async (t) => {
    const f = await fixture(t);
    const old = f.runtime.connections.get("p1");
    const deliveries = f.store.snapshot().deliveries;
    let attempts = 0,
      live = true;
    old.close = async () => {
      if (++attempts <= failures) throw Error("FAKE_CLOSE_FAILED");
      live = false;
    };
    await assert.rejects(f.runtime.connect("p1"), /FAKE_CLOSE_FAILED/);
    assert.equal(f.runtime.project("p1").connectionStatus, "error");
    assert.equal(f.runtime.connections.has("p1"), false);
    await f.runtime.close();
    assert.equal(
      live,
      false,
      `retired transport lost after ${attempts} close attempt(s)`,
    );
    assert.equal(f.runtime.connecting.size, 0);
    assert.equal(f.runtime.project("p1").connectionStatus, "error");
    assert.deepEqual(f.store.snapshot().deliveries, deliveries);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.sent.length, 0);
  });
async function operatorSelectionFixture(t) {
  const f = await fixture(t),
    old = await setChild(f, "pi");
  const resumed = { ...old, id: "resumed-pi", terminalHandle: "resumed-pi" };
  f.runtime.orca.targets = async () => [old, resumed];
  await f.store.transact((s) => {
    Object.assign(s.projects[0], {
      allowedChatIds: ["group-a", "group-b"],
      chatTargets: { "group-a": old.id, "group-b": old.id, dm: old.id },
    });
  });
  return { ...f, old, resumed };
}

test("operator default-target chatId selects only that enabled group and preserves accepted origins", async (t) => {
  const f = await operatorSelectionFixture(t);
  await f.runtime.incoming("p1", {
    ...chatEvent("prior-selection-task", "fake task", "group-a"),
    chatType: "group",
    mentionedBot: true,
  });
  const before = f.store.snapshot(),
    sent = f.sent.length,
    prompts = f.prompts.length;
  assert.equal(
    before.deliveries.at(-1).target.terminalHandle,
    f.old.terminalHandle,
  );
  const result = await f.runtime.agentAction("p1", {
    action: "default-target",
    chatId: "group-a",
    targetId: f.resumed.id,
  });
  const after = f.store.snapshot(),
    p = after.projects[0];
  assert.equal(result.target.terminalHandle, f.resumed.terminalHandle);
  assert.deepEqual(p.chatTargets, {
    "group-a": f.resumed.id,
    "group-b": f.old.id,
    dm: f.old.id,
  });
  assert.equal(p.defaultTarget, before.projects[0].defaultTarget);
  assert.equal(
    f.runtime.selectedTarget(p, "dm").terminalHandle,
    f.old.terminalHandle,
  );
  assert.deepEqual(after.deliveries, before.deliveries);
  assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(after.decisions, before.decisions);
  assert.equal(f.sent.length, sent);
  assert.equal(f.prompts.length, prompts);
});

test("operator default-target without chatId retains project default semantics", async (t) => {
  const f = await operatorSelectionFixture(t),
    before = f.store.snapshot();
  await f.runtime.agentAction("p1", {
    action: "default-target",
    targetId: f.resumed.id,
  });
  assert.equal(f.runtime.project("p1").defaultTarget, f.resumed.id);
  assert.deepEqual(
    f.runtime.project("p1").chatTargets,
    before.projects[0].chatTargets,
  );
});

test("operator default-target rejects unknown or malformed group destinations before discovery", async (t) => {
  const f = await operatorSelectionFixture(t),
    before = f.store.snapshot();
  let discoveries = 0;
  f.runtime.orca.targets = async () => {
    discoveries++;
    return [f.resumed];
  };
  for (const chatId of ["unknown", "dm", "", null, 12])
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action: "default-target",
        chatId,
        targetId: f.resumed.id,
      }),
    );
  assert.equal(discoveries, 0);
  assert.deepEqual(f.store.snapshot(), before);
});

test("operator default-target rechecks current authority after discovery and inside mutation", async (t) => {
  for (const kind of [
    "revoked",
    "paused",
    "owner",
    "binding",
    "closed",
    "mutation-revoked",
  ])
    await t.test(kind, async (t) => {
      const f = await operatorSelectionFixture(t);
      const invalidate = () =>
        f.store.transact((s) => {
          const p = s.projects[0];
          if (kind.includes("revoked")) p.allowedChatIds = [];
          if (kind === "paused") p.status = "paused";
          if (kind === "owner") p.ownerId = "fake-new-owner";
          if (kind === "binding") p.worktreeId = "foreign::workspace";
        });
      if (kind === "mutation-revoked") {
        const change = f.runtime.change.bind(f.runtime);
        f.runtime.change = async (fn) => {
          await invalidate();
          return change(fn);
        };
      } else
        f.runtime.orca.targets = async () => {
          if (kind === "closed") f.runtime.closed = true;
          else await invalidate();
          return [f.resumed];
        };
      await assert.rejects(
        f.runtime.agentAction("p1", {
          action: "default-target",
          chatId: "group-a",
          targetId: f.resumed.id,
        }),
      );
      assert.equal(f.runtime.project("p1").chatTargets["group-a"], f.old.id);
      assert.equal(f.runtime.project("p1").defaultTarget, f.old.id);
    });
});

test("operator default-target refuses absent or changed fresh target and cannot retarget private aliases", async (t) => {
  for (const kind of ["missing", "disappeared", "changed", "shared-id"])
    await t.test(kind, async (t) => {
      const f = await operatorSelectionFixture(t),
        before = f.store.snapshot();
      let calls = 0;
      f.runtime.orca.targets = async () => {
        calls++;
        if (kind === "missing" || (kind === "disappeared" && calls > 1))
          return [];
        if (kind === "shared-id")
          return [{ ...f.old, terminalHandle: "different-session" }];
        return [
          {
            ...f.resumed,
            ...(kind === "changed" && calls > 1
              ? { workspacePath: "/foreign", terminalHandle: "mismatch" }
              : {}),
          },
        ];
      };
      await assert.rejects(
        f.runtime.agentAction("p1", {
          action: "default-target",
          chatId: "group-a",
          targetId: kind === "shared-id" ? f.old.id : f.resumed.id,
        }),
      );
      assert.deepEqual(f.store.snapshot(), before);
    });
});

test("projected sender metadata cannot enter journal/model input or bypass foreign-owner exclusion", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  const raw = (open_id, message_id) => ({
    event_id: message_id,
    sender: {
      sender_type: "user",
      sender_id: { open_id },
      actorId: "ou_owner",
      senderType: "user",
      extra: { data: "PRIVATE_SENDER_METADATA" },
    },
    message: {
      message_id,
      chat_id: "chat1",
      chat_type: "p2p",
      message_type: "text",
      content: '{"text":"test input"}',
    },
  });
  const foreign = parseFeishuInbound(
    raw("stranger", "foreign-projection"),
    "bot",
  );
  await f.runtime.incoming("p1", foreign);
  assert.equal(f.prompts.length, before);
  const owner = parseFeishuInbound(raw("ou_owner", "owner-projection"), "bot");
  await f.runtime.incoming("p1", owner);
  await f.runtime.incoming("p1", owner);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.direction === "inbound").length,
    1,
  );
  assert.equal(
    JSON.stringify([f.store.snapshot(), f.prompts]).includes(
      "PRIVATE_SENDER_METADATA",
    ),
    false,
  );
});

test("observed nullable sender user_id crosses actual SDK and Runtime only for authorized owner", async (t) => {
  const f = await fixture(t),
    actual = await import("@larksuiteoapi/node-sdk"),
    { FeishuConnection } = await import("../src/feishu.mjs");
  let waiter;
  const c = new FeishuConnection({
    appId: "fake",
    appSecret: "fake-secret",
    sdk: {
      EventDispatcher: actual.EventDispatcher,
      Client: class {
        request = async () => ({ code: 0, bot: { open_id: "bot" } });
      },
      WSClient: class {
        constructor(o) {
          this.o = o;
        }
        start({ eventDispatcher }) {
          this.dispatcher = eventDispatcher;
          this.o.onReady();
        }
        close() {}
      },
    },
    onMessage: async (event) => {
      const result = await f.runtime.incoming("p1", event);
      waiter({ result, event });
    },
    onError: (e) => waiter({ error: e.code, diagnostic: e.ingressDiagnostic }),
  });
  t.after(() => c.close());
  await c.connect();
  const raw = (actor, id, chatType = "p2p") => ({
    event_id: id,
    sender: {
      sender_type: "user",
      sender_id: { open_id: actor, user_id: null, union_id: null },
    },
    message: {
      message_id: id,
      chat_id: "chat1",
      chat_type: chatType,
      message_type: "text",
      content: '{"text":"synthetic owner input"}',
    },
  });
  const deliver = async (event) => {
    let timer;
    const completed = new Promise((resolve, reject) => {
      waiter = resolve;
      timer = setTimeout(() => reject(Error("SDK event deadline")), 2000);
    });
    try {
      await c.ws.dispatcher.invoke(
        {
          schema: "2.0",
          header: {
            event_id: event.event_id,
            event_type: "im.message.receive_v1",
          },
          event,
        },
        { needCheck: false },
      );
      return await completed;
    } finally {
      clearTimeout(timer);
    }
  };
  const before = f.prompts.length;
  const owner = await deliver(raw("ou_owner", "nullable-owner"));
  assert.equal(owner.result?.status, "received");
  assert.equal(f.prompts.length, before + 1);
  const absent = raw("ou_owner", "nullable-owner");
  delete absent.sender.sender_id.user_id;
  delete absent.sender.sender_id.union_id;
  assert.deepEqual(owner.event, parseFeishuInbound(absent, "bot"));
  const foreign = await deliver(raw("stranger", "nullable-foreign"));
  assert.equal(foreign.result?.status, "ignored");
  const group = await deliver(raw("ou_owner", "nullable-group", "group"));
  assert.equal(group.result?.status, "ignored");
  await deliver(raw("ou_owner", "nullable-owner"));
  assert.equal(f.prompts.length, before + 1);
  const invalid = await deliver(raw(null, "nullable-required-invalid"));
  assert.equal(invalid.error, "EVENT_ERROR");
  assert.deepEqual(invalid.diagnostic.detail, {
    field: "open_id",
    type: "null",
  });
  assert.equal(f.prompts.length, before + 1);
  const inbound = f.store
    .snapshot()
    .messages.filter((m) => m.direction === "inbound");
  assert.equal(inbound.length, 1);
  assert.equal(JSON.stringify(inbound).includes('"user_id"'), false);
  assert.equal(JSON.stringify(inbound).includes('"union_id"'), false);
});

test("registered current SDK handler retires gen7 ingress display fault after gen8 authorized received", async (t) => {
  const f = await fixture(t),
    actual = await import("@larksuiteoapi/node-sdk"),
    { FeishuConnection } = await import("../src/feishu.mjs");
  let latest, notify;
  const sdk = {
    EventDispatcher: actual.EventDispatcher,
    Client: class {
      request = async () => ({ code: 0, bot: { open_id: "bot" } });
    },
    WSClient: class {
      constructor(o) {
        this.o = o;
      }
      start({ eventDispatcher }) {
        this.dispatcher = eventDispatcher;
        this.o.onReady();
      }
      getConnectionStatus() {
        return { state: "connected" };
      }
      close() {}
    },
  };
  f.runtime.clock = () => 1000;
  f.runtime.connectionFactory = (options) =>
    (latest = new FeishuConnection({
      ...options,
      sdk,
      clock: () => 1000,
      onMessage: async (e) => {
        const result = await options.onMessage(e);
        notify?.(result);
        return result;
      },
    }));
  await f.store.transact((s) => {
    s.projects[0].componentHealth.transport.generation = 6;
  });
  await f.runtime.connectNow("p1");
  await latest.handlers.onError({ stage: "ingress", code: "EVENT_ERROR" });
  const old = f.runtime.project("p1").componentHealth.ingress.fault;
  assert.equal(old.generation, 7);
  await f.runtime.connectNow("p1");
  t.after(() => f.runtime.close());
  assert.equal(
    f.runtime.project("p1").componentHealth.ingress.state,
    "blocked",
  );
  const deliver = async (actorId, messageId) => {
    let timer;
    const handled = new Promise((resolve, reject) => {
      notify = resolve;
      timer = setTimeout(
        () => reject(Error("registered handler deadline")),
        2000,
      );
    });
    const event = {
      sender: {
        sender_type: "user",
        sender_id: { open_id: actorId, user_id: null },
      },
      message: {
        message_id: messageId,
        chat_id: "chat1",
        chat_type: "p2p",
        message_type: "text",
        content: '{"text":"synthetic received message"}',
      },
    };
    try {
      await latest.ws.dispatcher.invoke(
        {
          schema: "2.0",
          header: { event_id: messageId, event_type: "im.message.receive_v1" },
          event,
        },
        { needCheck: false },
      );
      return await handled;
    } finally {
      clearTimeout(timer);
    }
  };
  const before = f.prompts.length;
  assert.equal(
    (await deliver("stranger", "ignored-foreign-display")).status,
    "ignored",
  );
  assert.equal(
    f.runtime.project("p1").componentHealth.ingress.state,
    "blocked",
  );
  assert.equal(f.prompts.length, before);
  assert.equal(
    (await deliver("ou_owner", "accepted-current-display")).status,
    "received",
  );
  const health = f.runtime.project("p1").componentHealth;
  assert.equal(health.transport.generation, 8);
  assert.equal(health.ingress.state, "observing");
  assert.equal(health.ingress.fault, null);
  assert.deepEqual(health.ingress.lastFault, old);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(
    (await deliver("ou_owner", "accepted-current-display")).status,
    "duplicate",
  );
  assert.equal(f.prompts.length, before + 1);
  assert.deepEqual(
    f.runtime.project("p1").componentHealth.ingress.lastFault,
    old,
  );
});

test("status tags: an untagged native completion gains 【IDLE】 on the wire while the stored row keeps the author text", async (t) => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.runtime.incoming("p1", {
    eventId: "tag-origin",
    messageId: "tag-origin",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "private",
    text: "状态",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [{ id: "tag-answer", text: "已经完成", userText: d.text }],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  // The wire carries the default idle tag; the stored row stays the author's.
  assert.equal(f.sent[0].text, "已经完成\n\n【IDLE】");
  const row = f.store
    .snapshot()
    .messages.find((m) => m.replyTo === d.id && m.kind === "message");
  assert.equal(row.text, "已经完成");
});

test("status tags: a truthful trailing 【执行中】 native completion is delivered unchanged", async (t) => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.runtime.incoming("p1", {
    eventId: "tag-running-origin",
    messageId: "tag-running-origin",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "private",
    text: "状态",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  f.runtime.native = {
    read: async () => ({
      ...nativeSnapshot([]),
      completions: [
        {
          id: "tag-running",
          text: "仍在执行，稍后汇报\n\n【执行中】",
          userText: d.text,
        },
      ],
    }),
  };
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, "仍在执行，稍后汇报\n\n【执行中】");
});

test("status tags: the forced blocked native alert never duplicates its tag", async (t) => {
  const f = await nativeFaultFixture(t);
  await f.runtime.syncNative();
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  const alert = f.store
    .snapshot()
    .messages.find((m) => m.kind === "native-alert");
  // The source text already ends with the blocked tag; the forced wire
  // normalization must reproduce it exactly, not append a second one.
  assert.equal(alert.text, f.sent[0].text);
  assert.ok(f.sent[0].text.endsWith("【阻塞】"));
});

test("status tags: the report fault notice is forced 【阻塞】 on the wire though its source text carries none", async (t) => {
  const f = await fixture(t, { git: false });
  await failReportWake(f, "blocked");
  const [notice] = reportNotices(f.store);
  assert.equal(notice.status, "sent");
  // The queued notice's own sentence has no tag at all: the wire's blocked
  // tag comes from the kind's forced normalization alone, so dropping the
  // force would leave the fault untagged.
  assert.equal(notice.text.endsWith("【阻塞】"), false);
  assert.equal(f.sent[0].text, notice.text + "\n\n【阻塞】");
});

test("status tags: the blocked delivery notice carries 【阻塞】 at the source and on the wire", async (t) => {
  const f = await fixture(t);
  const delivery = {
    id: "dlv-tag-blocked",
    projectId: "p1",
    kind: "decision",
    status: "blocked",
    source: { chatId: "private", chatType: "p2p" },
    createdAt: f.runtime.clock(),
  };
  await f.store.transact((s) => {
    s.deliveries.push(structuredClone(delivery));
  });
  await f.runtime.blockedNotice(f.runtime.project("p1"), delivery);
  await f.runtime.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "【核心负责人】消息未能提交，目标会话或模型当前不可用。请检查该会话配置；没有改发其他会话，也不会自动重试。\n\n【阻塞】",
  );
  const row = f.store
    .snapshot()
    .messages.find((m) => m.text?.includes("消息未能提交"));
  // The tag lives in the stored row itself, so restarts and reuse keep it.
  assert.equal(row.text, f.sent[0].text);
});
