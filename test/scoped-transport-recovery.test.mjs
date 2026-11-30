// scoped-transport-recovery：单项目 transport-only 恢复动作的验收。
// 生产等价组合（真实 Store、真实 Worker 线程 WS 宿主、隔离适配器对）上证明：
//   1. 红对照：已部署版的普通 reconnect（runtime.connect → 全局 flushNow）
//      会把旁项目排队的投递与加急外发一并排干；
//   2. 新动作 repair-transport 只替换该项目的故障槽位：旁项目与本项目的
//      排队行零增量、零模型回合、零 Feishu 发送、旁项目连接槽对象不变；
//   3. 重复/过期代次/app 不符/未知项目/形状错误的调用全部有界拒绝且零写入；
//      同代并发调用恰好一个成功、恰好一个新 Worker；恢复后两个项目各自
//      照常收到自己的入站消息。
// 该动作只存在于携带它的组合里：旧 P3 没有该面板动作、也没有该运行时方法，
// 无法调用（见 src/main.mjs 中 handle("repair-transport") 的说明）。
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import test from "node:test";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { Store, createProject } from "../src/core.mjs";

const eventually = async (fn, label, timeout = 20000) => {
  const end = Date.now() + timeout;
  while (!fn()) {
    assert.ok(Date.now() < end, label);
    await new Promise((r) => setTimeout(r, 10));
  }
};

// Feishu 帧（与 claude-handover-window 的 source()/other() 同形）。
const frame = (openId, messageId, chatId, text) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: openId } },
  message: {
    message_id: messageId,
    chat_id: chatId,
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});

async function open(t, { plans } = {}) {
  const base = await realpath(
    await mkdtemp(join(tmpdir(), "scoped-transport-recovery-")),
  );
  const planList = [];
  const plan = (steps, scenario) => {
    const p = {
      gate: new Int32Array(new SharedArrayBuffer(64)),
      steps,
      scenario,
    };
    planList.push(p);
    return p;
  };
  // 固定的连接序列：启动 [pa 故障配方, pb 正常]，repair #1 → pa 替换 #1，
  // repair #2（并发相位的胜者）→ pa 替换 #2。每个配方一个全新 gate，
  // 替换槽位不会继承旧 gate 的故障触发位。
  const paFault = plan([], "post-ready-terminal");
  const pbPlan = plan([frame("OWNER-B", "om_b1", "oc_b", "B 自己的新消息")]);
  const paRepair1 = plan(
    [frame("OWNER-A", "om_a1", "oc_a", "A 自己的新消息")],
    "post-ready-terminal",
  );
  const paRepair2 = plan([
    frame("OWNER-A", "om_a2", "oc_a", "A 替换槽位后的新消息"),
  ]);
  plans?.(paFault, pbPlan, paRepair1, paRepair2);
  const turns = [];
  const rest = [];
  const f = await fixture(t, {
    base,
    wsFixture(index) {
      const p = planList[index - 1];
      assert.ok(p, "connection plan " + index);
      return {
        gate: p.gate.buffer,
        rawSteps: p.steps,
        scenario: p.scenario ?? "normal",
      };
    },
    onRestClient(client) {
      client.im.message.create = async (request) => {
        rest.push({
          receiveId: request?.data?.receive_id,
          uuid: request?.data?.uuid,
        });
        return { code: 0, data: { message_id: "om_out" + rest.length } };
      };
    },
  });
  // 两个健康旁项目组合：pa 将被故意故障；pb 是全程健康的邻项目。
  // 各自预先压一条排队投递（flush 的观测面），pb 另压一条排队加急外发
  // （flushMessagesNow 的观测面）。
  const wsA = join(base, "ws-a");
  const wsB = join(base, "ws-b");
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  const store = new Store(join(f.domain.actualRoot, "state.json"));
  await store.load();
  await store.transact((s) => {
    for (const spec of [
      {
        id: "pa",
        name: "Alpha",
        app: "FAKE-APP-A",
        owner: "OWNER-A",
        terminal: "ta",
        worktreeId: "wpa",
        ws: wsA,
      },
      {
        id: "pb",
        name: "Beta",
        app: "FAKE-APP-B",
        owner: "OWNER-B",
        terminal: "tb",
        worktreeId: "wpb",
        ws: wsB,
      },
    ]) {
      s.projects.push(
        createProject({
          id: spec.id,
          name: spec.name,
          workspacePath: spec.ws,
          worktreeId: spec.worktreeId,
          terminalHandle: spec.terminal,
          appId: spec.app,
          ownerId: spec.owner,
          bootstrapStatus: "delivered",
          introductionEstablished: true,
        }),
      );
      s.deliveries.push({
        id: "historical-" + spec.id,
        projectId: spec.id,
        kind: "bootstrap",
        status: "turn_started",
        text: "FAKE",
        source: {
          chatId: "oc_" + spec.id,
          chatType: "p2p",
          actorId: spec.owner,
        },
        target: {
          id: "owner",
          terminalHandle: spec.terminal,
          worktreeId: spec.worktreeId,
          workspacePath: spec.ws,
          harness: "codex",
        },
        createdAt: 1,
      });
    }
  });
  f.values.set("app:pa", "SECRET-A");
  f.values.set("app:pb", "SECRET-B");
  f.values.set("token:pa", "a".repeat(64));
  f.values.set("token:pb", "c".repeat(64));
  const plugin = f.start({
    orca: {
      async workspaces() {
        return [];
      },
      async send(project, text) {
        turns.push({ terminal: project?.terminalHandle, text });
        return { status: "turn_started" };
      },
    },
  });
  f.handle = plugin;
  const instance = await plugin.ready;
  await instance.recovery;
  const runtime = instance.runtime;
  await eventually(
    () =>
      runtime.project("pa").connectionStatus === "connected" &&
      runtime.project("pb").connectionStatus === "connected",
    "两个项目均已连接",
  );
  // 启动自身以一次全局 flushNow 收尾（runtime.#startNow）；排队的观测量
  // 必须在启动完成后落库，否则会在启动 flush 中被排干。
  await instance.store.transact((s) => {
    for (const spec of [
      {
        delivery: "a-turn",
        id: "pa",
        owner: "OWNER-A",
        terminal: "ta",
        worktreeId: "wpa",
        ws: wsA,
      },
      {
        delivery: "b-turn",
        id: "pb",
        owner: "OWNER-B",
        terminal: "tb",
        worktreeId: "wpb",
        ws: wsB,
      },
    ]) {
      s.deliveries.push({
        id: spec.delivery,
        projectId: spec.id,
        kind: "message",
        status: "queued",
        text: `排队的任务（${spec.id}）`,
        source: {
          chatId: "oc_" + spec.id,
          chatType: "p2p",
          actorId: spec.owner,
        },
        target: {
          id: "owner",
          terminalHandle: spec.terminal,
          worktreeId: spec.worktreeId,
          workspacePath: spec.ws,
          harness: "codex",
        },
        createdAt: 2,
      });
    }
    s.messages.push({
      id: "b-urgent",
      projectId: "pb",
      direction: "outbound",
      kind: "notice",
      urgency: "urgent",
      status: "queued",
      ownerId: "OWNER-B",
      text: "B 的加急通知",
      createdAt: 3,
    });
    // 本项目自己的排队外发：证明 transport-only 恢复连项目范围的 flush 都不跑
    // （非 transport-only 的 connectNow 收尾会对本项目做一次 scoped
    // flushMessagesNow，把这一行发走）。
    s.messages.push({
      id: "a-urgent",
      projectId: "pa",
      direction: "outbound",
      kind: "notice",
      urgency: "urgent",
      status: "queued",
      ownerId: "OWNER-A",
      text: "A 的加急通知",
      createdAt: 4,
    });
  });
  const generationOf = (id) => {
    const g = instance.store.snapshot().projects.find((p) => p.id === id)
      ?.componentHealth?.transport?.generation;
    assert.equal(Number.isSafeInteger(g), true, id + " 有传输代次");
    return g;
  };
  const row = (id) =>
    instance.store.snapshot().deliveries.find((d) => d.id === id);
  const notice = () =>
    instance.store.snapshot().messages.find((m) => m.id === "b-urgent");
  const ownNotice = () =>
    instance.store.snapshot().messages.find((m) => m.id === "a-urgent");
  const release = (gate) => {
    Atomics.add(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  const acked = (gate, n) =>
    eventually(() => Atomics.load(gate, 4) >= n, n + " 个回执");
  return {
    f,
    instance,
    runtime,
    paFault,
    pbPlan,
    paRepair1,
    paRepair2,
    turns,
    rest,
    generationOf,
    row,
    notice,
    ownNotice,
    release,
    acked,
    call: (name, input) => f.handlers.get(name)(input),
  };
}

const faultPa = async (h) => {
  Atomics.store(h.paFault.gate, 8, 1);
  h.release(h.paFault.gate);
  await eventually(
    () => h.runtime.project("pa").connectionStatus === "error",
    "pa 槽位被宿主围栏为故障",
  );
};

test(
  "红对照：已部署版的普通 reconnect 走全局 flush，把旁项目排队的投递与加急外发一并排干",
  { timeout: 60000 },
  async (t) => {
    const h = await open(t);
    assert.equal(h.turns.length, 0);
    assert.equal(h.rest.length, 0);
    // 普通修复入口（reconnect → runtime.connect）：writeConnection +
    // connectNow（非 transport-only）+ ensureBootstrapNow + 全局 flushNow。
    await h.call("reconnect", { id: "pa" });
    const s = h.instance.store.snapshot();
    // 旁项目 pb 的排队投递被提交为本回合的模型调用……
    assert.equal(h.row("b-turn").status, "turn_started");
    assert.ok(
      h.turns.some((x) => x.terminal === "tb"),
      "pb 的排队任务已被提交",
    );
    // ……其排队加急外发也被发往 Feishu。
    assert.equal(h.notice().status, "sent");
    assert.ok(
      h.rest.some((r) => r.receiveId === "OWNER-B"),
      "pb 的加急外发已经离开本机",
    );
  },
);

test(
  "transport-only 恢复拒绝健康槽位，不换连接也不动任何队列",
  { timeout: 60000 },
  async (t) => {
    const h = await open(t);
    const paSlot = h.runtime.connections.get("pa");
    const before = {
      row: { ...h.row("a-turn") },
      ownNotice: { ...h.ownNotice() },
      peerRow: { ...h.row("b-turn") },
      peerNotice: { ...h.notice() },
    };
    const generation = h.generationOf("pa");

    await assert.rejects(
      () =>
        h.call("repair-transport", {
          id: "pa",
          appId: "FAKE-APP-A",
          generation,
        }),
      /传输槽未处于可恢复的故障状态/,
    );

    assert.equal(h.f.counts.workers, 2, "健康槽位不产生新 Worker");
    assert.equal(h.runtime.connections.get("pa"), paSlot, "健康槽位对象不变");
    assert.equal(h.generationOf("pa"), generation, "健康槽位代次不变");
    assert.deepEqual(h.row("a-turn"), before.row);
    assert.deepEqual(h.ownNotice(), before.ownNotice);
    assert.deepEqual(h.row("b-turn"), before.peerRow);
    assert.deepEqual(h.notice(), before.peerNotice);
    assert.deepEqual(h.turns, []);
    assert.deepEqual(h.rest, []);
  },
);

test(
  "transport-only 恢复：只换本项目故障槽位，旁项目零增量；恢复后两项目各自照常收发；重复/过期代次/app 不符/未知项目/并发调用全部有界",
  { timeout: 120000 },
  async (t) => {
    const h = await open(t);
    assert.equal(h.f.handlers.has("repair-transport"), true);
    const pbSlot = h.runtime.connections.get("pb");
    const beforeB = { ...h.row("b-turn") };
    const beforeUrgent = { ...h.notice() };
    const genA = h.generationOf("pa");
    let routeResumes = 0;
    h.runtime.attachClaudeRouting({
      resume() {
        routeResumes++;
      },
      claims() {
        return false;
      },
    });

    await faultPa(h);
    assert.equal(h.generationOf("pa"), genA, "故障本身不动代次");

    // 新候选能力入口：本项目、绑定 app 与调用方观测到的传输代次全部核验后，
    // 仅替换该项目的传输槽位。
    assert.deepEqual(
      await h.call("repair-transport", {
        id: "pa",
        appId: "FAKE-APP-A",
        generation: genA,
      }),
      { ok: true },
    );
    assert.equal(h.f.counts.workers, 3, "恰好一个新 Worker");
    const pa = h.instance.store.snapshot().projects.find((p) => p.id === "pa");
    assert.equal(pa.componentHealth.transport.generation, genA + 1);
    assert.equal(pa.componentHealth.transport.state, "connected");
    assert.equal(pa.componentHealth.transport.fault, null);
    assert.equal(h.runtime.project("pa").connectionStatus, "connected");
    assert.equal(routeResumes, 0, "transport-only 恢复不恢复业务会话");

    // 原槽位已退役；迟到的故障回调被原 attempt 的授权守卫拒绝，不能把新代次
    // 写成故障，也不能借旧槽位触发业务动作。
    const recovered = { ...pa.componentHealth.transport };
    assert.throws(
      () =>
        h.f.callbacks[0].onError(
          Object.assign(new Error("stale transport callback"), {
            stage: "transport",
          }),
        ),
      /Atomic plugin unavailable/,
    );
    assert.deepEqual(
      h.instance.store.snapshot().projects.find((item) => item.id === "pa")
        .componentHealth.transport,
      recovered,
      "旧代回调不能写当前传输健康",
    );

    // 零增量窗口：旁项目排队行逐字节不变、零模型回合、零 Feishu 发送、
    // 旁项目连接槽对象不变；本项目自己的排队行同样未被排干（无任何 flush）。
    assert.deepEqual(h.row("b-turn"), beforeB);
    assert.deepEqual(h.notice(), beforeUrgent);
    assert.deepEqual(h.row("a-turn").status, "queued");
    assert.deepEqual(
      h.ownNotice().status,
      "queued",
      "本项目排队外发同样未被排干",
    );
    assert.deepEqual(h.turns, []);
    assert.deepEqual(h.rest, []);
    assert.equal(h.runtime.connections.get("pb"), pbSlot);

    // 有界拒绝：重复（同代次已消费）/ 过期 / 未来 / app 不符 / 未知项目 /
    // 形状错误 —— 全部在进入替换设施之前拒绝，零写入、零 Worker。
    const refusals = [
      [
        "重复调用（代次已前移）",
        { id: "pa", appId: "FAKE-APP-A", generation: genA },
        /传输代次已变化/,
      ],
      [
        "过期代次",
        { id: "pa", appId: "FAKE-APP-A", generation: genA - 1 },
        /传输代次已变化/,
      ],
      [
        "未来代次",
        { id: "pa", appId: "FAKE-APP-A", generation: genA + 99 },
        /传输代次已变化/,
      ],
      [
        "app 与项目绑定不一致",
        { id: "pa", appId: "FAKE-APP-B", generation: genA + 1 },
        /app 与项目绑定不一致/,
      ],
      [
        "未知项目",
        { id: "px", appId: "FAKE-APP-A", generation: 0 },
        /项目不存在/,
      ],
      ["缺字段", { id: "pa" }, /需要恰好 id、appId、generation/],
      [
        "多字段",
        { id: "pa", appId: "FAKE-APP-A", generation: genA + 1, extra: 1 },
        /需要恰好 id、appId、generation/,
      ],
    ];
    for (const [label, input, pattern] of refusals) {
      await assert.rejects(
        () => h.call("repair-transport", input),
        pattern,
        label,
      );
    }
    assert.equal(h.f.counts.workers, 3, "拒绝不产生新 Worker");
    assert.deepEqual(h.row("b-turn"), beforeB, "拒绝不写旁项目");
    assert.deepEqual(h.ownNotice().status, "queued");
    assert.deepEqual(h.turns, []);
    assert.deepEqual(h.rest, []);

    // 让第一次恢复后的槽位再次明确进入故障，随后验证同代并发只会消费一次。
    Atomics.store(h.paRepair1.gate, 8, 1);
    h.release(h.paRepair1.gate);
    await eventually(
      () => h.runtime.project("pa").connectionStatus === "error",
      "第一次恢复后的槽位再次故障",
    );

    // 同代并发：恰好一个成功、一个被代次栅栏拒绝，恰好一个新 Worker。
    const genNext = h.generationOf("pa");
    const raced = await Promise.allSettled([
      h.call("repair-transport", {
        id: "pa",
        appId: "FAKE-APP-A",
        generation: genNext,
      }),
      h.call("repair-transport", {
        id: "pa",
        appId: "FAKE-APP-A",
        generation: genNext,
      }),
    ]);
    const fulfilled = raced.filter((r) => r.status === "fulfilled");
    const rejected = raced.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "并发恰好一个成功");
    assert.deepEqual(fulfilled[0].value, { ok: true });
    assert.equal(rejected.length, 1, "并发恰好一个被拒");
    assert.match(String(rejected[0].reason?.message), /传输代次已变化/);
    assert.equal(h.f.counts.workers, 4, "并发只产生一个新 Worker");
    assert.equal(h.generationOf("pa"), genNext + 1);
    assert.equal(h.runtime.project("pa").connectionStatus, "connected");
    assert.deepEqual(h.turns, []);
    assert.deepEqual(h.rest, []);

    // 旁项目照常接收自己的消息：B 的入站照常授权、确认并进入自己的回合
    // （普通入站 flush 是全局的，这是入站路径自身的既有语义；此处之后
    // 不再对排队行做零增量断言）。
    h.release(h.pbPlan.gate);
    await h.acked(h.pbPlan.gate, 1);
    await eventually(
      () =>
        h.turns.some((x) => x.terminal === "tb") &&
        h.instance.store
          .snapshot()
          .messages.some(
            (m) =>
              m.projectId === "pb" &&
              m.direction === "inbound" &&
              m.status === "received",
          ),
      "B 收到并处理了自己的消息",
    );
    assert.ok(
      h.rest.some((r) => r.receiveId === "OWNER-B"),
      "B 的加急外发照常发出",
    );

    // 被恢复的项目同样照常接收自己的消息：A 的入站经替换后的槽位送达。
    h.release(h.paRepair2.gate);
    await h.acked(h.paRepair2.gate, 1);
    await eventually(
      () =>
        h.instance.store
          .snapshot()
          .messages.some(
            (m) =>
              m.projectId === "pa" &&
              m.direction === "inbound" &&
              m.status === "received",
          ),
      "A 经替换后的槽位收到自己的消息",
    );
    assert.equal(h.runtime.project("pb").connectionStatus, "connected");
  },
);
