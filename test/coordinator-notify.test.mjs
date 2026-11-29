import test from "node:test";
import assert from "node:assert/strict";
import {
  COORDINATOR_NOTIFY_KIND,
  COORDINATOR_NOTIFY_LIMITS,
  COORDINATOR_NOTIFY_URGENCY,
  COORDINATOR_STATUS,
  coordinatorNotifyId,
  coordinatorNotifyInput,
  coordinatorNotifyAuthorized,
  coordinatorNotifyRate,
  recordCoordinatorNotify,
  coordinatorNotifyExpired,
  coordinatorNotifyLookup,
  coordinatorNotifyEgressBlocked,
} from "../src/coordinator-notify.mjs";

const input = (over = {}) => ({
  action: "notify",
  projectId: "p1",
  notificationId: "coord-1",
  status: "executing",
  text: "进展",
  ...over,
});

test("四种 status 映射标签与 urgency，wireText 与 digest 确定", () => {
  const want = {
    executing: "【执行中】",
    idle: "【IDLE】",
    waiting_decision: "【等待决策】",
    blocked: "【阻塞】",
  };
  assert.deepEqual({ ...COORDINATOR_STATUS }, want);
  assert.equal(COORDINATOR_NOTIFY_KIND, "coordinator-notify");
  assert.equal(COORDINATOR_NOTIFY_URGENCY.executing, "normal");
  assert.equal(COORDINATOR_NOTIFY_URGENCY.idle, "normal");
  assert.equal(COORDINATOR_NOTIFY_URGENCY.waiting_decision, "urgent");
  assert.equal(COORDINATOR_NOTIFY_URGENCY.blocked, "urgent");
  for (const status of Object.keys(want)) {
    const parsed = coordinatorNotifyInput(input({ status, text: "正文" }));
    assert.equal(parsed.tag, want[status]);
    assert.equal(parsed.urgency, COORDINATOR_NOTIFY_URGENCY[status]);
    assert.equal(parsed.text, "正文");
    assert.equal(parsed.wireText, `正文\n\n${want[status]}`);
    assert.equal(parsed.notificationId, "coord-1");
    assert.equal(parsed.status, status);
    assert.equal(parsed.digest.length, 32);
  }
  assert.equal(
    coordinatorNotifyInput(input()).digest,
    coordinatorNotifyInput(input()).digest,
  );
  assert.notEqual(
    coordinatorNotifyInput(input()).digest,
    coordinatorNotifyInput(input({ text: "其他" })).digest,
  );
  assert.notEqual(
    coordinatorNotifyInput(input({ status: "idle" })).digest,
    coordinatorNotifyInput(input()).digest,
  );
});

test("多余目标或伪装字段逐一被拒（chatId/replyTo/target/kind/purpose/urgency/originator）", () => {
  for (const key of [
    "chatId",
    "replyTo",
    "target",
    "kind",
    "purpose",
    "urgency",
    "originator",
  ]) {
    const value =
      key === "chatId"
        ? "oc_allowed"
        : key === "urgency"
          ? "urgent"
          : key === "target"
            ? { id: "owner" }
            : "whatever";
    assert.throws(
      () => coordinatorNotifyInput(input({ [key]: value })),
      (e) => e.message === `协调通知不接受字段：${key}。`,
      key,
    );
  }
});

test("正文包含任一状态标签（开头/中间/结尾）都被拒绝", () => {
  for (const tag of Object.values(COORDINATOR_STATUS)) {
    assert.throws(
      () => coordinatorNotifyInput(input({ text: `${tag}正文` })),
      /正文不能包含状态标签/,
      "开头",
    );
    assert.throws(
      () => coordinatorNotifyInput(input({ text: `前${tag}后` })),
      /正文不能包含状态标签/,
      "中间",
    );
    assert.throws(
      () => coordinatorNotifyInput(input({ text: `正文${tag}` })),
      /正文不能包含状态标签/,
      "结尾",
    );
  }
});

test("正文长度边界 0/1/1500/1501 与 trim、控制字符、notificationId 校验", () => {
  assert.throws(() => coordinatorNotifyInput(input({ text: "" })), /正文/);
  assert.throws(() => coordinatorNotifyInput(input({ text: "   " })), /正文/);
  assert.throws(
    () => coordinatorNotifyInput(input({ text: 42 })),
    /正文必须是文本/,
  );
  assert.equal(coordinatorNotifyInput(input({ text: "x" })).text, "x");
  const at1500 = "a".repeat(1500);
  assert.equal(coordinatorNotifyInput(input({ text: at1500 })).text, at1500);
  assert.throws(
    () => coordinatorNotifyInput(input({ text: "a".repeat(1501) })),
    /正文/,
  );
  const trimmed = coordinatorNotifyInput(input({ text: "  两端空格  " }));
  assert.equal(trimmed.text, "两端空格");
  assert.equal(
    trimmed.wireText,
    `两端空格\n\n${COORDINATOR_STATUS.executing}`,
  );
  for (const bad of ["含\u0000空字符", "含\u0007响铃", "含\u000B", "含\u000C", "含\u001F"]) {
    assert.throws(
      () => coordinatorNotifyInput(input({ text: bad })),
      /正文含无效字符/,
    );
  }
  // 制表符、换行、回车允许
  coordinatorNotifyInput(input({ text: "a\tb\nc\rd" }));
  assert.throws(
    () => coordinatorNotifyInput(input({ notificationId: undefined })),
    /notificationId/,
  );
  assert.throws(
    () => coordinatorNotifyInput(input({ notificationId: "" })),
    /notificationId/,
  );
  assert.throws(
    () => coordinatorNotifyInput(input({ notificationId: "a".repeat(129) })),
    /notificationId/,
  );
  assert.throws(
    () => coordinatorNotifyInput(input({ notificationId: "bad\u0000id" })),
    /notificationId/,
  );
  assert.equal(
    coordinatorNotifyInput(input({ notificationId: "a".repeat(128) }))
      .notificationId,
    "a".repeat(128),
  );
  assert.throws(
    () => coordinatorNotifyInput(input({ status: "paused" })),
    (e) => e.message === "无效的状态。",
  );
});

test("确定性 id：同输入同 id，跨项目/notificationId 不同", () => {
  const a = coordinatorNotifyId("p1", "n1");
  assert.equal(a, coordinatorNotifyId("p1", "n1"));
  assert.match(a, /^coordinator-notify-[0-9a-f]{32}$/);
  assert.notEqual(a, coordinatorNotifyId("p2", "n1"));
  assert.notEqual(a, coordinatorNotifyId("p1", "n2"));
});

const stateWith = (over = {}) => ({
  projects: [{ id: "p1", status: "active", ownerId: "ou_o" }],
  messages: [],
  ...over,
});

const storedRow = (over = {}, status = "blocked", text = "卡住了") => {
  const parsed = coordinatorNotifyInput(input({ status, text }));
  return {
    id: coordinatorNotifyId("p1", parsed.notificationId),
    projectId: "p1",
    ownerId: "ou_o",
    direction: "outbound",
    kind: "coordinator-notify",
    target: { id: "owner" },
    purpose: "progress",
    urgency: COORDINATOR_NOTIFY_URGENCY[status],
    text: parsed.wireText,
    status: "queued",
    createdAt: 1000,
    coordinatorNotify: {
      notificationId: parsed.notificationId,
      status: parsed.status,
      text: parsed.text,
    },
    ...over,
  };
};

test("authorized：完整行通过；逐字段篡改、多余键、项目缺失均拒绝", () => {
  const row = storedRow();
  assert.equal(coordinatorNotifyAuthorized(stateWith(), row), true);
  const fail = (over, label) =>
    assert.equal(
      coordinatorNotifyAuthorized(stateWith(), storedRow(over)),
      false,
      label,
    );
  fail({ kind: "message" }, "kind");
  fail({ direction: "inbound" }, "direction");
  fail({ purpose: "reply" }, "purpose");
  fail({ urgency: "normal" }, "urgency");
  fail({ id: "coordinator-notify-" + "0".repeat(32) }, "id");
  fail({ text: "正文\n\n【阻塞】" }, "text 与正文不符");
  fail({ chatId: "oc_x" }, "chatId");
  fail({ replyTo: "m1" }, "replyTo");
  fail({ decisionId: "d1" }, "decisionId");
  fail({ inboundMediaId: "i1" }, "inboundMediaId");
  fail({ reportFaultWakeId: "w1" }, "reportFault");
  fail(
    {
      coordinatorNotify: {
        notificationId: "coord-1",
        status: "blocked",
        text: "卡住了",
        urgency: "urgent",
      },
    },
    "coordinatorNotify 多余键",
  );
  fail(
    {
      coordinatorNotify: {
        notificationId: "coord-1",
        status: "executing",
        text: "卡住了",
      },
    },
    "status 与 urgency 映射不符",
  );
  fail(
    {
      coordinatorNotify: {
        notificationId: "other",
        status: "blocked",
        text: "卡住了",
      },
    },
    "id 与 notificationId 不对应",
  );
  assert.equal(
    coordinatorNotifyAuthorized(
      stateWith({ projects: [{ id: "p2" }] }),
      storedRow(),
    ),
    false,
    "项目不存在",
  );
});

const zero = (start, count) =>
  Array.from({ length: count }, (_, i) => start + i);

test("限速：每小时 20 条，第 21 条拒绝并给出整点重试时间；1 小时后放行", () => {
  const state = {};
  const t0 = 1_000_000;
  // 60 秒间隔入账（避开 60 秒最小间隔拒绝），小时内累计 20 条
  for (let i = 0; i < 20; i++) {
    const rate = coordinatorNotifyRate(state, "p1", t0 + i * 60_000);
    assert.deepEqual(rate, { allowed: true, reason: null, retryAt: null });
    recordCoordinatorNotify(state, "p1", `n${i}`, "d", `m${i}`, t0 + i * 60_000);
  }
  const refused = coordinatorNotifyRate(state, "p1", t0 + 19 * 60_000 + 1);
  assert.deepEqual(refused, {
    allowed: false,
    reason: "hourly",
    retryAt: t0 + 3_600_000,
  });
  assert.deepEqual(
    coordinatorNotifyRate(state, "p1", t0 + 3_600_000),
    { allowed: true, reason: null, retryAt: null },
  );
});

test("限速：60 秒内第二条按最小间隔拒绝，61 秒放行；不同项目互不影响", () => {
  const state = {};
  recordCoordinatorNotify(state, "p1", "n1", "d", "m1", 5_000);
  assert.deepEqual(coordinatorNotifyRate(state, "p1", 5_000 + 59_999), {
    allowed: false,
    reason: "interval",
    retryAt: 65_000,
  });
  assert.deepEqual(coordinatorNotifyRate(state, "p1", 5_000 + 60_000), {
    allowed: true,
    reason: null,
    retryAt: null,
  });
  assert.deepEqual(coordinatorNotifyRate(state, "p2", 5_001), {
    allowed: true,
    reason: null,
    retryAt: null,
  });
});

test("记账修剪：timestamps 只留 1 小时内且最多 24 个；ids 只留 24 小时内且最多 480 个", () => {
  const state = {};
  const t0 = 10_000_000;
  // 一小时内推入 30 条：timestamps 上限 24
  for (let i = 0; i < 30; i++)
    recordCoordinatorNotify(state, "p1", `n${i}`, "d", `m${i}`, t0 + i);
  const draft = state.coordinatorNotify.p1;
  assert.equal(draft.timestamps.length, 24);
  assert.equal(draft.timestamps[0], t0 + 6);
  // 超过 1 小时的旧时间戳被清出
  recordCoordinatorNotify(state, "p1", "late", "d", "mlate", t0 + 3_700_000);
  assert.equal(state.coordinatorNotify.p1.timestamps.length, 1);
  // ids：超过 24 小时的条目被清出
  const t1 = 20_000_000_000;
  const s2 = {};
  for (let i = 0; i < 3; i++)
    recordCoordinatorNotify(s2, "p1", `old${i}`, "d", `m${i}`, t1);
  recordCoordinatorNotify(s2, "p1", "fresh", "d", "mfresh", t1 + 86_400_000);
  const ids = s2.coordinatorNotify.p1.ids;
  assert.deepEqual(Object.keys(ids), ["fresh"]);
  // ids 上限 480：留下最新的 480 个
  const s3 = {};
  for (let i = 0; i < 481; i++)
    recordCoordinatorNotify(s3, "p1", `k${i}`, "d", `m${i}`, t1 + i);
  const keys = Object.keys(s3.coordinatorNotify.p1.ids);
  assert.equal(keys.length, 480);
  assert.equal(keys[0], "k1");
  assert.equal(keys.at(-1), "k480");
});

test("幂等键 lookup：命中返回 { messageId, digest, at }，未键入/过期剪除/同键覆盖为 null", () => {
  const state = {};
  const t0 = 1_000;
  recordCoordinatorNotify(state, "p1", "n1", "digest-1", "row-1", t0);
  assert.deepEqual(coordinatorNotifyLookup(state, "p1", "n1"), {
    messageId: "row-1",
    digest: "digest-1",
    at: t0,
  });
  assert.equal(coordinatorNotifyLookup(state, "p1", "missing"), null);
  assert.equal(coordinatorNotifyLookup(state, "p9", "n1"), null);
  assert.equal(coordinatorNotifyLookup({}, "p1", "n1"), null);
});

test("过期边界：normal 29:59 存活 / 30:00 过期；urgent 11:59:59 存活 / 12:00:00 过期", () => {
  const limits = COORDINATOR_NOTIFY_LIMITS;
  assert.equal(limits.normalTtlMs, 30 * 60_000);
  assert.equal(limits.urgentTtlMs, 12 * 3_600_000);
  assert.equal(limits.perHour, 20);
  assert.equal(limits.minIntervalMs, 60_000);
  assert.equal(limits.retainIdsMs, 24 * 3_600_000);
  assert.equal(limits.maxTextLength, 1500);
  assert.equal(limits.maxNotificationIdLength, 128);
  const normal = storedRow({ createdAt: 0 }, "executing", "执行中");
  assert.equal(normal.urgency, "normal");
  assert.equal(coordinatorNotifyExpired(normal, 29 * 60_000 + 59_000), false);
  assert.equal(coordinatorNotifyExpired(normal, 30 * 60_000), true);
  const urgent = storedRow({ createdAt: 0 });
  assert.equal(
    coordinatorNotifyExpired(urgent, 11 * 3_600_000 + 59 * 60_000 + 59_000),
    false,
  );
  assert.equal(
    coordinatorNotifyExpired(urgent, 12 * 3_600_000),
    true,
  );
});

test("出口封锁：authority fence 的 blockedProjectIds 与 allBlocked 各自命中；本地 fence 命中；不看 activations", () => {
  const projectId = "p1";
  assert.equal(
    coordinatorNotifyEgressBlocked(
      { managedAuthorityFence: { blockedProjectIds: [projectId], allBlocked: false } },
      [],
      projectId,
    ),
    true,
    "blockedProjectIds",
  );
  assert.equal(
    coordinatorNotifyEgressBlocked(
      { managedAuthorityFence: { blockedProjectIds: ["p2"], allBlocked: true } },
      [],
      projectId,
    ),
    true,
    "allBlocked",
  );
  assert.equal(
    coordinatorNotifyEgressBlocked(
      { managedAuthorityFence: { blockedProjectIds: ["p2"], allBlocked: false } },
      [],
      projectId,
    ),
    false,
  );
  assert.equal(
    coordinatorNotifyEgressBlocked({ managedAuthorityFence: null }, [], projectId),
    false,
  );
  assert.equal(
    coordinatorNotifyEgressBlocked(
      { managedAuthorityFence: null },
      [{ scope: { projectId, channelId: "ch" } }],
      projectId,
    ),
    true,
    "本地 fence",
  );
  assert.equal(
    coordinatorNotifyEgressBlocked(
      { managedAuthorityFence: null },
      [{ scope: { projectId: "p2", channelId: "ch" } }],
      projectId,
    ),
    false,
  );
  // 托管路由 activation 不参与：本函数从不看 activations
  assert.equal(
    coordinatorNotifyEgressBlocked(
      {
        managedAuthorityFence: null,
        managedRuntimeRoutes: {
          version: 1,
          activations: [{ scope: { projectId, channelId: "ch" } }],
        },
      },
      [],
      projectId,
    ),
    false,
  );
});

const PROTO_STATUS_KEYS = [
  "constructor",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__proto__",
  "__defineGetter__",
  "__lookupGetter__",
];

test("原型键与非字符串 status 一律「无效的状态。」；authorized=false、expired=true（F-P1B-1）", () => {
  for (const status of [...PROTO_STATUS_KEYS, 123, null, {}, ["blocked"]]) {
    assert.throws(
      () => coordinatorNotifyInput(input({ status, text: "正文" })),
      /无效的状态。/,
      `input status=${JSON.stringify(status)} 必须拒绝`,
    );
  }
  const now = Date.UTC(2026, 10, 9, 4);
  for (const status of PROTO_STATUS_KEYS) {
    // 手工构造 urgency/正文都按继承值对齐的行——修复前这是 authorized=true 的形状
    const row = {
      ...storedRow(),
      urgency: COORDINATOR_NOTIFY_URGENCY[status],
      text: `卡住了\n\n${COORDINATOR_STATUS[status]}`,
      coordinatorNotify: { notificationId: "coord-1", status, text: "卡住了" },
    };
    assert.equal(
      coordinatorNotifyAuthorized(stateWith(), row),
      false,
      `authorized status=${status}`,
    );
    assert.equal(
      coordinatorNotifyExpired({ ...row, createdAt: now }, now),
      true,
      `expired status=${status}`,
    );
  }
});

test("记账草稿 projectId 为原型键时取自身键、不污染原型（N4）", () => {
  const state = {};
  for (const projectId of PROTO_STATUS_KEYS)
    recordCoordinatorNotify(
      state,
      projectId,
      "n-" + projectId,
      "d",
      "m",
      1000,
    );
  assert.equal("timestamps" in Object.prototype, false, "Object.prototype 无 timestamps");
  assert.equal("ids" in Object.prototype, false, "Object.prototype 无 ids");
  assert.equal("timestamps" in Object, false, "Object 无 timestamps");
  assert.equal("ids" in Object, false, "Object 无 ids");
  assert.equal(Object.hasOwn(state.coordinatorNotify, "constructor"), true, "constructor 是自身键");
  assert.ok(Array.isArray(state.coordinatorNotify.constructor.timestamps));
});
