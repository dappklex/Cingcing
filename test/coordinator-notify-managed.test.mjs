// 托管服务项目的唯一普通出口例外：协调通知。
// 状态形状与 claude-routing-entry 的 handover 组合一致（ownerPilotLedger +
// managedRuntimeRoutes.activations 落盘后重载，load 校验接受 blocked/closed）；
// 线级守卫用真实 FeishuConnection（observeTextEgress）+ fake sdk 的
// defaultHttpInstance 走 observeFeishuEgressHttp：普通 send 在
// attempt.assertCurrent（managedLegacyBlocked）处被拒——零 HTTP 出口、行
// uncertain；notify 是唯一放行的出口，送达 owner 私聊一次。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import {
  Runtime,
  attachRuntimeOwnership,
  claimRuntimeManagedRoute,
} from "../src/runtime.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { coordinatorNotifyId } from "../src/coordinator-notify.mjs";

const MESSAGE_ENDPOINT = "https://open.feishu.cn/open-apis/im/v1/messages";

function wireSdk() {
  const botRequests = [];
  // 只记录消息端点 POST —— 真正出网的调用。
  const wireCalls = [];
  const http = {
    post: async () => ({ code: 0, expire: 7200, tenant_access_token: "t" }),
    request: async (config) => {
      if (config?.url === MESSAGE_ENDPOINT) {
        wireCalls.push(config);
        return { code: 0, data: { message_id: "om_out_" + wireCalls.length } };
      }
      botRequests.push(config);
      return { code: 0, bot: { open_id: "ou_bot" } };
    },
  };
  class Client {
    constructor(options) {
      this.options = options;
      // observeTextEgress 时这里是被守卫包装过的 httpInstance。
      this.http = options.httpInstance ?? http;
    }
    request = (config) => this.http.request(config);
    im = {
      message: {
        create: (payload) =>
          this.http.request({
            url: MESSAGE_ENDPOINT,
            method: "POST",
            params: payload.params,
            data: payload.data,
          }),
      },
    };
  }
  class EventDispatcher {
    register(map) {
      this.handlers = map;
      return this;
    }
  }
  class WSClient {
    constructor(options) {
      this.options = options;
    }
    async start() {
      this.options.onReady?.();
    }
    async close() {}
  }
  return {
    sdk: {
      AppType: { SelfBuild: 0 },
      Client,
      EventDispatcher,
      WSClient,
      defaultHttpInstance: http,
    },
    wireCalls,
    botRequests,
  };
}

async function managedFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-notify-managed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const stateFile = join(dir, "state.json");
  // 先落一份带项目的初始 state；bootstrapStatus delivered：不产生开场白。
  const bootstrap = new Store(stateFile);
  await bootstrap.load();
  await bootstrap.transact((s) => {
    s.projects.push(
      createProject({
        id: "p1",
        name: "托管项目",
        workspacePath: workspace,
        worktreeId: "p1-worktree",
        terminalHandle: "p1-terminal",
        appId: "cli_1",
        ownerId: "ou_owner",
        allowedChatIds: [],
        defaultTarget: "dm-agent",
        targets: [
          {
            id: "dm-agent",
            label: "私聊对象",
            workspacePath: workspace,
            worktreeId: "p1-dm-worktree",
            terminalHandle: "p1-terminal",
            harness: "codex",
          },
        ],
        bootstrapStatus: "delivered",
        introductionEstablished: true,
      }),
    );
  });
  // 与 claude-routing-entry 的 seedHandover 同一动作：托管状态并进文件再重载。
  // activation 的 approvalId 不在注册审批表内：ownerApproval 分支的
  // managedAudienceMatches 需要进站 source，而线级出口守卫传 undefined，
  // 注册审批的 activation 压不住出口；非注册审批走 projectId 命中分支，
  // 恰好是「压普通出口、不涉协调通知」的状态形状（协调通知不看 activations）。
  await writeFile(
    stateFile,
    JSON.stringify({
      ...JSON.parse(await readFile(stateFile, "utf8")),
      ownerPilotLedger: {
        approvalId: ownerPilotApprovalId,
        projectId: "p1",
        chatId: "oc_dm",
        appId: "cli_1",
        ownerId: "ou_owner",
        bindingRevision: 0,
        ledgerFileId: "a".repeat(64),
      },
      managedRuntimeRoutes: {
        version: 1,
        activations: [
          {
            activationId: "op_1",
            approvalId: "approval_other_site",
            approvalRevision: 1,
            scope: {
              projectId: "p1",
              channelId: "private:oc_dm",
              agentId: "owner",
            },
            sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
            actorId: "ou_owner",
            endpoint: {
              endpointId: "cli_fixture",
              appId: "cli_1",
              brand: "feishu",
              ownerId: "ou_owner",
            },
            targetId: "owner",
            bindingRevision: 0,
            workspaceRealpath: workspace,
            profileId: "prof",
            profileRevision: 1,
            contractVersion: "cv",
            costApprovalId: "cost",
            state: "blocked",
            code: "closed",
            enrollmentId: "enr_1",
            sources: [
              {
                sourceKey: "om_decision_1",
                eventId: "evt_1",
                inputDigest: "d".repeat(64),
                route: "managed",
                state: "admitted",
                code: "managed_admitted",
                dispatchId: "dsp_1",
              },
            ],
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  const store = new Store(stateFile);
  await store.load();
  const { sdk, wireCalls } = wireSdk();
  let now = Date.UTC(2026, 10, 9, 4);
  const connectionFactory = () =>
    new FeishuConnection({
      appId: "cli_1",
      appSecret: "secret",
      sdk,
      clock: () => now,
    });
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => (k === "app:p1" ? "secret" : undefined),
      set: async () => {},
    },
    orca: { send: async () => ({ status: "input_accepted" }) },
    connectionFactory,
    clock: () => now,
    cliPath: "/app/cli.mjs",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  return {
    runtime,
    store,
    dir,
    connectionFactory,
    wireCalls,
    notify: (notificationId, text, status = "executing") =>
      runtime.agentAction("p1", { action: "notify", notificationId, status, text }),
    flush: () => runtime.flushMessagesNow({ projectId: "p1" }),
  };
}

const notifyRow = (f, notificationId) =>
  f.store
    .snapshot()
    .messages.find(
      (m) =>
        m.kind === "coordinator-notify" &&
        m.coordinatorNotify?.notificationId === notificationId,
    );

test("managed 项目：普通 send 线级被拒零出口（uncertain），notify 唯一例外 wire 级送达 owner", async (t) => {
  const f = await managedFixture(t);
  await f.runtime.connect("p1");
  // 普通 send：入队 → flush 声明行 → attempt.assertCurrent（managedLegacyBlocked）
  // 拒绝 → 行 uncertain、零 HTTP 出口。
  await f.runtime.agentAction("p1", { action: "send", text: "普通进展" });
  const ordinary = f.store
    .snapshot()
    .messages.find((m) => m.direction === "outbound" && m.kind !== "coordinator-notify");
  assert.equal(ordinary.status, "uncertain");
  assert.equal(f.wireCalls.length, 0);

  // 协调通知：同一托管项目上唯一放行的普通出口。
  const before = f.store.snapshot();
  const receipt = await f.notify("mx1", "协调例外", "blocked");
  assert.equal(receipt.status, "sent");
  assert.equal(receipt.externalId, "om_out_1");
  const after = f.store.snapshot();
  assert.equal(f.wireCalls.length, 1);
  const row = notifyRow(f, "mx1");
  assert.equal(row.status, "sent");
  const payload = f.wireCalls[0];
  assert.equal(payload.data.receive_id, "ou_owner"); // owner 私聊
  assert.equal(payload.data.msg_type, "text");
  assert.equal(JSON.parse(payload.data.content).text, "协调例外\n\n【阻塞】");
  assert.equal(payload.data.uuid, row.id);
  // 幂等：重复 flush 不重发。
  await f.flush();
  assert.equal(f.wireCalls.length, 1);
  // 除消息行与限速草稿外，其余 state（deliveries/ledger/routes/fence）零写动。
  const strip = (s) => {
    const copy = { ...s };
    delete copy.messages;
    delete copy.coordinatorNotify;
    return copy;
  };
  assert.deepEqual(strip(after), strip(before));
  assert.deepEqual(
    after.messages
      .filter((m) => m.kind === "coordinator-notify")
      .map((m) => m.id),
    [row.id],
  );
});

test("authority fence blockedProjectIds 压住 notify：认领前 cancelled(fenced) 零出口、无 SEND_UNCERTAIN", async (t) => {
  const f = await managedFixture(t);
  await f.runtime.connect("p1");
  await f.runtime.change((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
  });
  const receipt = await f.notify("af1", "被墓碑压住", "executing");
  // 入队成功、认领前守卫即落确定的 cancelled(fenced)（不进出口 catch，
  // 无 SEND_UNCERTAIN 记账、lastError 不写「发送结果不确定」），零出口。
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.coordinatorNotify.cancelReason, "fenced");
  const row = notifyRow(f, "af1");
  assert.equal(row.status, "cancelled");
  assert.equal(row.coordinatorNotify.cancelReason, "fenced");
  assert.equal(f.wireCalls.length, 0);
  assert.equal(
    f.store.snapshot().projects.find((p) => p.id === "p1").componentHealth
      ?.egress?.fault?.code,
    undefined,
    "无 SEND_UNCERTAIN",
  );
  await f.flush();
  await f.flush();
  assert.equal(notifyRow(f, "af1").status, "cancelled");
  assert.equal(f.wireCalls.length, 0);
});

test("authority fence allBlocked 压住 notify：零出口，urgent 也不例外", async (t) => {
  const f = await managedFixture(t);
  await f.runtime.connect("p1");
  await f.runtime.change((s) => {
    s.managedAuthorityFence = { blockedProjectIds: [], allBlocked: true };
  });
  await f.notify("ab1", "全站墓碑压住", "blocked");
  const row = notifyRow(f, "ab1");
  assert.equal(row.status, "cancelled");
  assert.equal(row.coordinatorNotify.cancelReason, "fenced");
  assert.equal(f.wireCalls.length, 0);
  await f.flush();
  assert.equal(f.wireCalls.length, 0);
});

test("本地 fence（托管路由 port.fence）压住 notify：认领前 cancelled(fenced) 零出口", async (t) => {
  const f = await managedFixture(t);
  // 先接管（真实入口 API），再认领路由并落 fence，最后连接：
  // 连接捕获的 intent 在托管的 isCurrent 链里保持现势。
  attachRuntimeOwnership(f.runtime, {
    connectionFactory: f.connectionFactory,
    run: (fn) => fn(),
    receipt: (fn) => fn(),
    write: (fn) => fn(),
    assertAdmission: () => {},
    close: async () => {},
  });
  const port = claimRuntimeManagedRoute({ runtime: f.runtime, consume: () => {} });
  port.fence({
    scope: { projectId: "p1", channelId: "oc_dm" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    approvalId: "op_fence", // 非注册审批 → projectId 命中即封锁
    endpoint: { appId: "cli_1" },
  });
  await f.runtime.connect("p1");
  await f.notify("lf1", "被本地 fence 压住", "executing");
  const row = notifyRow(f, "lf1");
  assert.equal(row.status, "cancelled");
  assert.equal(row.coordinatorNotify.cancelReason, "fenced");
  assert.equal(f.wireCalls.length, 0);
  assert.equal(
    f.store.snapshot().projects.find((p) => p.id === "p1").componentHealth
      ?.egress?.fault?.code,
    undefined,
    "无 SEND_UNCERTAIN",
  );
  await f.flush();
  assert.equal(f.wireCalls.length, 0);
});

test("手改 queued 行 ownerId：发送瞬时 owner 复核拒绝、零 wire、行 uncertain（M13）", async (t) => {
  const f = await managedFixture(t);
  await f.runtime.connect("p1");
  // ownerId 是目的地身份的唯一闸门：authorized 与认领复核都不钉 owner，
  // 唯一拦点是发送瞬间的 row.ownerId === 项目现势 ownerId
  //（#coordinatorNotifyCurrent），在真实连接线上由 attempt.assertCurrent
  // 于任何 HTTP 之前执行。认领已成功、拒绝发生在认领之后，按既有出口
  // 语义落 uncertain（R2 的认领前 cancelled 只覆盖 fence/篡改/过期）。
  // 本钉必须在真实 FeishuConnection 线上：egress 套件的假 transport 不走
  // attempt 边界，代表不了这条守卫（probe4 4d 同一组合）。
  const id = coordinatorNotifyId("p1", "t1");
  await f.runtime.change((s) => {
    s.messages.push({
      id,
      projectId: "p1",
      ownerId: "ou_attacker",
      direction: "outbound",
      kind: "coordinator-notify",
      target: { id: "owner" },
      purpose: "progress",
      urgency: "normal",
      text: "x\n\n【执行中】",
      status: "queued",
      createdAt: Date.UTC(2026, 10, 9, 4),
      coordinatorNotify: { notificationId: "t1", status: "executing", text: "x" },
    });
  });
  await f.flush();
  const row = f.store.snapshot().messages.find((m) => m.id === id);
  assert.equal(f.wireCalls.length, 0, "零 wire");
  assert.equal(row.status, "uncertain");
  await f.flush();
  assert.equal(f.wireCalls.length, 0, "重试 flush 不重发");
});
