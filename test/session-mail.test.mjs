import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store, canNotify } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { OrcaAdapter } from "../src/orca.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import {
  SESSION_MAIL_TIMEOUT_MS,
  SESSION_MAIL_LATE_GRACE_MS,
  sessionMailRouteApplies,
  sessionMailReplyMatches,
  sessionMailReceiptFromRequest,
  sessionMailSelectableSessions,
  sessionMailListText,
} from "../src/session-mail.mjs";
import { observeBinding } from "../src/binding-follow.mjs";

// Session-mail fixture: the same shape as the binding-follow fixture plus the
// orchestration primitives (sessions / seat / send / inbox / request-show).
async function smFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "sm-rt-"));
  execFileSync("git", ["init", "--quiet", dir]);
  const statePath = join(dir, "state.json");
  let store = new Store(statePath);
  await store.load();
  const secrets = new Map();
  const sent = [];
  const prompts = [];
  const commands = [];
  const mails = [];
  const descriptors = [];
  const orca = {
    rows: [{ handle: "term1", agentIdentity: "codex", connected: true }],
    workers: new Set(),
    mainWs: null,
    sessions: [],
    seats: [],
    seatSeq: 0,
    inboxBySeat: new Map(),
    requests: new Map(),
    sendOutcome: "ok",
    createSeatFail: false,
  };
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length, chatId: "oc-dm-owner" };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 11, 9, 4);
  const makeRuntime = () => new Runtime({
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
      command: async (...args) => {
        commands.push(args);
        return { status: "input_accepted" };
      },
      terminals: async (p) => {
        await orca.beforeTerminals?.(p);
        // The real terminal list reports seat terminals too (they are
        // terminals, just agent-less).
        const seats = orca.seats.filter((s) => s.worktreeId === p?.worktreeId);
        if (orca.mainWs && p?.worktreeId === orca.mainWs.worktreeId) return seats;
        return [...orca.rows, ...seats];
      },
      authorizedMainWorkspace: async () => {
        await orca.beforeWorkspace?.();
        return orca.mainWs;
      },
      listWorkerTerminals: async () => ({
        workerTerminals: orca.workers,
        autoAllowed: true,
      }),
      targets: async () => [],
      sessions: async () => {
        await orca.beforeSessions?.();
        return orca.sessions;
      },
      createSeat: async (p) => {
        if (orca.createSeatFail) throw new Error("host down");
        const handle = "term_seat_" + ++orca.seatSeq;
        orca.seats.push({
          handle,
          worktreeId: p.worktreeId,
          agentIdentity: null,
          connected: true,
          writable: true,
          orphaned: false,
          executionHostId: "local",
        });
        return { handle };
      },
      sendSessionMail: async (args) => {
        mails.push({ ...args, atCall: now });
        const row = store
          .snapshot()
          .projects.find((x) => x.id === "p1")
          ?.sessionMail?.at(-1);
        assert.ok(
          row && ["queued", "sending"].includes(row.status),
          "mail row must be persisted before the Orca send",
        );
        if (orca.sendOutcome === "ok")
          return {
            messageId: "sm_" + mails.length,
            requestId: "req_" + mails.length,
          };
        if (orca.sendOutcome === "refused") {
          const error = new Error("orca_session_unreachable");
          error.code = "orca_session_unreachable";
          throw error;
        }
        if (orca.sendOutcome === "reset")
          throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        throw new Error("socket exploded");
      },
      sessionInbox: async (handle) => {
        await orca.beforeInbox?.();
        return orca.inboxBySeat.get(handle) ?? [];
      },
      requestShow: async (requestId) => orca.requests.get(requestId) ?? null,
    },
    connectionFactory: (descriptor) => {
      descriptors.push(descriptor);
      return { ...transport };
    },
    clock: () => now,
    cliPath: "/app/cli.mjs",
    native: {
      read: async () => ({
        identity: "term1:pty1:provider1",
        complete: true,
        pending: [],
        completions: [],
      }),
    },
  });
  let runtime = makeRuntime();
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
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
  sent.length = 0;
  const promptBaseline = prompts.length;
  const deliveryBaseline = store.snapshot().deliveries.length;
  let selection = 0;
  const seedPreferred = async (over = {}) => {
    const p = project();
    const chosen = {
      kind: "session",
      orcaSessionId: "sess-1",
      worktreeId: p.worktreeId,
      projectWorktreeId: p.worktreeId,
      selectionId: "selection-" + ++selection,
      ownerId: p.ownerId,
      appId: p.appId,
      brand: p.brand ?? "feishu",
      harness: "codex",
      title: "测试结构化会话",
      source: "command",
      at: now,
      ...over,
    };
    if (!orca.sessions.some((s) => s.orcaSessionId === chosen.orcaSessionId))
      orca.sessions.push({
        kind: "chat",
        worktreeId: chosen.worktreeId,
        orcaSessionId: chosen.orcaSessionId,
        agent: chosen.harness,
        title: chosen.title,
      });
    await store.transact((s) => {
      const p = s.projects.find((x) => x.id === "p1");
      p.bindingFollowPreferred = chosen;
    });
  };
  const project = () => store.snapshot().projects.find((x) => x.id === "p1");
  const mailRows = () => project().sessionMail ?? [];
  const mailRow = () => mailRows().at(-1);
  const mailNotices = () =>
    store
      .snapshot()
      .messages.filter((m) => m.purpose === "mail-notice");
  const mailVotes = () =>
    store.snapshot().messages.filter((m) => m.purpose === "mail-reply");
  const dmWire = () => sent.filter((d) => d.receiveId === "dm");
  return {
    get runtime() { return runtime; },
    get store() { return store; },
    restart: async () => {
      await runtime.close();
      store = new Store(statePath);
      await store.load();
      runtime = makeRuntime();
      runtime.endpoint = "http://127.0.0.1:12345";
      await runtime.start();
    },
    dir,
    sent,
    prompts,
    commands,
    descriptors,
    promptBaseline,
    deliveryBaseline,
    mails,
    orca,
    advance: (ms) => {
      now += ms;
    },
    clock: () => now,
    seedPreferred,
    project,
    mailRows,
    mailRow,
    mailNotices,
    mailVotes,
    dmWire,
    setSendOutcome: (m) => {
      orca.sendOutcome = m;
    },
  };
}

const smEvent = (messageId, text, over = {}) => ({
  eventId: "ev-" + messageId,
  messageId,
  actorId: "ou_owner",
  chatId: "dm",
  chatType: "p2p",
  text,
  ...over,
});

const replyFor = (row, over = {}) => ({
  id: "reply_" + (over.tag ?? row.sentMessageId),
  threadId: row.sentMessageId,
  fromHandle: `orca_session_id:${row.sessionOrcaId}`,
  subject: "Re: 飞书来信",
  body: "已完成处理。",
  ...over,
});

const completedRequest = (row, id = row.sentMessageId) => ({
  state: "completed",
  method: "orchestration.send",
  requestId: row.requestId,
  receipt: {
    message: {
      id,
      from_handle: row.seatHandle,
      to_handle: `orca_session_id:${row.sessionOrcaId}`,
      subject: `飞书来信 ${row.sourceMessageId}`,
    },
  },
});

// ---------------------------------------------------------------------------
// Pure contracts
// ---------------------------------------------------------------------------

test("pure: route applies only to non-command p2p text with a session preference", () => {
  const p = {
    bindingFollowPreferred: { kind: "session", orcaSessionId: "s1" },
  };
  assert.equal(sessionMailRouteApplies(p, { chatType: "p2p", text: "你好" }), true);
  assert.equal(sessionMailRouteApplies(p, { chatType: "group", text: "你好" }), false);
  assert.equal(sessionMailRouteApplies(p, { chatType: "p2p", text: "/clear" }), false);
  assert.equal(sessionMailRouteApplies(p, { chatType: "p2p", text: "/rebind session 1" }), false);
  assert.equal(sessionMailRouteApplies(p, { chatType: "p2p", text: "  " }), false);
  assert.equal(
    sessionMailRouteApplies(
      { bindingFollowPreferred: { kind: "terminal", handle: "t" } },
      { chatType: "p2p", text: "你好" },
    ),
    false,
  );
  assert.equal(sessionMailRouteApplies({}, { chatType: "p2p", text: "你好" }), false);
});

test("pure: reply match requires exact thread anchor and exact sender session", () => {
  const row = {
    status: "sent",
    sentMessageId: "sm_1",
    sessionOrcaId: "sess-1",
  };
  assert.equal(sessionMailReplyMatches(row, replyFor(row)), true);
  assert.equal(
    sessionMailReplyMatches(row, replyFor(row, { threadId: "sm_other" })),
    false,
  );
  assert.equal(
    sessionMailReplyMatches(
      row,
      replyFor(row, { fromHandle: "orca_session_id:sess-9" }),
    ),
    false,
  );
  assert.equal(
    sessionMailReplyMatches(row, replyFor(row, { fromHandle: null })),
    false,
  );
  assert.equal(
    sessionMailReplyMatches({ ...row, sentMessageId: null }, replyFor(row)),
    false,
  );
  assert.equal(
    sessionMailReplyMatches({ ...row, status: "answered" }, replyFor(row)),
    false,
  );
  assert.equal(
    sessionMailReplyMatches({ ...row, status: "stale" }, replyFor(row)),
    false,
  );
  assert.equal(
    sessionMailReplyMatches({ ...row, sessionOrcaId: undefined }, replyFor(row)),
    false,
  );
});

test("pure: an expired mail accepts its anchored reply only within the late grace window", () => {
  const base = Date.UTC(2026, 11, 9, 4);
  const row = {
    status: "expired",
    createdAt: base,
    sentMessageId: "sm_1",
    sessionOrcaId: "sess-1",
  };
  assert.equal(
    sessionMailReplyMatches(row, replyFor(row), base + 1000),
    true,
    "within grace a late reply still anchors",
  );
  assert.equal(
    sessionMailReplyMatches(row, replyFor(row), base + SESSION_MAIL_LATE_GRACE_MS),
    true,
    "grace bound is inclusive",
  );
  assert.equal(
    sessionMailReplyMatches(row, replyFor(row), base + SESSION_MAIL_LATE_GRACE_MS + 1),
    false,
    "beyond grace the row is history",
  );
});

test("pure: request-show reconciliation recovers the receipt only when completed", () => {
  const completed = {
    state: "completed",
    requestId: "req_1",
    receipt: {
      message: { id: "sm_9" },
      mutation: { requestId: "req_1" },
    },
  };
  assert.deepEqual(sessionMailReceiptFromRequest(completed), {
    messageId: "sm_9",
    requestId: "req_1",
  });
  assert.equal(
    sessionMailReceiptFromRequest({ state: "pending", requestId: "req_1" }),
    null,
  );
  assert.equal(sessionMailReceiptFromRequest(null), null);
  assert.equal(
    sessionMailReceiptFromRequest({ state: "completed" }),
    null,
    "completed without a receipt message id proves nothing",
  );
});

test("pure: selectable sessions filter kind chat of the scoped worktree deterministically", () => {
  const sessions = [
    { kind: "terminal", orcaSessionId: "t1", worktreeId: "w1", title: "B" },
    { kind: "chat", orcaSessionId: "c2", worktreeId: "w2", title: "A" },
    { kind: "chat", orcaSessionId: "c1", worktreeId: "w1", title: "B" },
    { kind: "chat", orcaSessionId: "c3", worktreeId: "w1", title: "A" },
    { kind: "chat", orcaSessionId: "", worktreeId: "w1", title: "X" },
  ];
  const picked = sessionMailSelectableSessions(sessions, "w1");
  assert.deepEqual(
    picked.map((s) => s.orcaSessionId),
    ["c3", "c1"],
    "title asc, then session id asc",
  );
  assert.match(sessionMailListText([]), /没有可验证的结构化会话/);
});

// ---------------------------------------------------------------------------
// Runtime wiring
// ---------------------------------------------------------------------------

test("SM1 owner p2p text is persisted as mail BEFORE the Orca send and never delivered to the terminal", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "请检查登录问题"));
  const row = f.mailRow();
  assert.equal(row.status, "sent");
  assert.equal(row.sentMessageId, "sm_1");
  assert.equal(row.requestId, "req_1");
  assert.equal(row.chatId, "dm");
  assert.equal(row.ownerId, "ou_owner");
  assert.equal(row.appId, "cli_1");
  assert.equal(row.sessionOrcaId, "sess-1");
  assert.equal(row.sourceMessageId, "m1");
  // No terminal delivery, no deputy: the ordinary agent saw nothing.
  assert.equal(f.prompts.length, f.promptBaseline);
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.projectId === "p1").length,
    f.deliveryBaseline,
  );
  assert.equal(f.mails.length, 1);
  assert.equal(f.mails[0].fromHandle, "term_seat_1");
  assert.equal(f.mails[0].toSessionId, "sess-1");
  assert.match(f.mails[0].body, /orchestration reply --id/);
  assert.match(f.mails[0].body, /请检查登录问题/);
});

test("SM2 commands and group chats never route to mail", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "/rebind session 9"));
  await f.runtime.incoming("p1", smEvent("m2", "/owner"));
  await f.runtime.incoming(
    "p1",
    smEvent("m3", "群里说话", { chatType: "group", chatId: "oc_group" }),
  );
  assert.equal(f.mailRow(), undefined);
  assert.equal(f.mails.length, 0);
});

test("SM3 reply anchors to thread_id and sender, one outbound vote, answered by the send receipt", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "请检查登录问题"));
  const row = f.mailRow();
  const seat = f.orca.seats[0].handle;
  // The reply lands on the seat inbox; the sweep commits evidence + one
  // unique outbox row in one transaction, then the ordinary durable Feishu
  // drain sends it and its receipt marks the mail answered.
  f.orca.inboxBySeat.set(seat, [replyFor(row)]);
  await f.runtime.flushNow();
  const current = f.mailRow();
  assert.equal(current.status, "answered");
  assert.equal(current.replyEvidence.replyMessageId, replyFor(row).id);
  const votes = f.mailVotes();
  assert.equal(votes.length, 1);
  assert.deepEqual(votes[0].mailReply, {
    mailId: row.id,
    replyMessageId: replyFor(row).id,
  });
  assert.equal(votes[0].ownerChat, true);
  assert.equal(votes[0].chatId, "dm");
  assert.ok(!votes[0].text.includes("迟到回执"));
  const wire = f.dmWire();
  assert.equal(wire.length, 1);
  assert.equal(wire[0].uuid, votes[0].id, "exactly-once by the existing uuid");
  // A second sweep with the same reply adds nothing.
  await f.runtime.flushNow();
  assert.equal(f.mailVotes().length, 1);
  assert.equal(f.dmWire().length, 1);
});

test("SM4 a reply with a wrong anchor or wrong sender is never attributed", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  const seat = f.orca.seats[0].handle;
  f.orca.inboxBySeat.set(seat, [
    replyFor(row, { threadId: "sm_other", tag: "wrongThread" }),
    replyFor(row, { fromHandle: "orca_session_id:sess-9", tag: "wrongSender" }),
    { id: "noreply", threadId: null, fromHandle: null, body: "聊天输出" },
  ]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "sent", "nothing matched");
  assert.equal(f.mailVotes().length, 0);
  assert.equal(f.dmWire().length, 0);
});

test("SM5 timeout expires once with a single notice; no resend and no deputy", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "sent");
  f.advance(SESSION_MAIL_TIMEOUT_MS + 1);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "expired");
  assert.equal(f.mailNotices().length, 1);
  assert.match(f.mailNotices()[0].text, /未收到按协议的回执/);
  assert.match(f.mailNotices()[0].text, /不会自动重发/);
  assert.equal(f.dmWire().length, 1);
  assert.equal(f.prompts.length, f.promptBaseline, "no deputy delivery");
  // Later sweeps never re-notice.
  f.advance(SESSION_MAIL_TIMEOUT_MS);
  await f.runtime.flushNow();
  assert.equal(f.mailNotices().length, 1);
  assert.equal(f.mails.length, 1, "no blind resend");
});

test("SM6 a late but authorized reply still answers once, tagged 迟到", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  f.advance(SESSION_MAIL_TIMEOUT_MS + 5_000);
  const seat = f.orca.seats[0].handle;
  f.orca.inboxBySeat.set(seat, [replyFor(row)]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "answered");
  const votes = f.mailVotes();
  assert.equal(votes.length, 1);
  assert.match(votes[0].text, /迟到回执/);
  assert.equal(f.mailRow().replyEvidence.late, true);
});

test("SM7 revoked preference: a late reply is recorded as evidence only and nothing is sent", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  await f.seedPreferred({ orcaSessionId: "sess-2", title: "别的会话" });
  const seat = f.orca.seats[0].handle;
  f.orca.inboxBySeat.set(seat, [replyFor(row)]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "stale");
  assert.equal(f.mailRow().replyEvidence.revoked, true);
  assert.equal(f.mailVotes().length, 0);
  assert.equal(f.dmWire().length, 0);
});

test("SM8 definitive host refusal fails the mail with one notice; never deputy", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.setSendOutcome("refused");
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "failed");
  assert.equal(f.mailRow().errorCode, "orca_session_unreachable");
  assert.equal(f.mailNotices().length, 1);
  assert.match(f.mailNotices()[0].text, /无法接收邮件/);
  assert.equal(f.prompts.length, f.promptBaseline, "never deputy");
});

test("SM9 uncertain without a request id expires honestly; with one, completed reconciles to sent", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.setSendOutcome("exploded");
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "uncertain");
  assert.equal(f.mailRow().requestId ?? null, null);
  // M3: the honest-uncertain notice now surfaces immediately (exactly once;
  // the later reconcile sweep dedupes against the same marker).
  assert.equal(f.mailNotices().length, 1);
  assert.match(f.mailNotices()[0].text, /发送结果不明/);
  // Crash-window reconcile: the request completed but no receipt was saved.
  f.setSendOutcome("ok");
  const row = f.mailRow();
  f.orca.requests.set(
    "req_manual",
    completedRequest({ ...row, requestId: "req_manual" }, "sm_recovered"),
  );
  await f.store.transact((s) => {
    const p = s.projects.find((x) => x.id === "p1");
    const r = p.sessionMail.find((x) => x.id === row.id);
    r.requestId = "req_manual";
  });
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "sent");
  assert.equal(f.mailRow().sentMessageId, "sm_recovered");
  assert.equal(f.mailRow().reconciledAt !== undefined, true);
});

test("SM10 seat lifecycle: dead seat is superseded with epoch+1 and the old mail keeps its own evidence", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const first = f.mailRows()[0];
  const firstSeat = first.seatHandle;
  assert.equal(firstSeat, "term_seat_1");
  assert.equal(first.seatEpoch, 1);
  // The seat dies (terminal list no longer reports it). The sent mail is NOT
  // reclassified: it stays sent on its own seat generation.
  f.orca.seats.shift();
  f.advance(1000);
  await f.runtime.incoming("p1", smEvent("m2", "第二条"));
  const second = f.mailRow();
  assert.equal(second.seatHandle, "term_seat_2");
  assert.equal(second.seatEpoch, 2);
  const seats = f.store.snapshot().sessionMailSeats;
  assert.deepEqual(seats.map((seat) => seat.epoch), [1, 2]);
  assert.equal(first.status, "sent");
  assert.equal(first.seatHandle, firstSeat, "old generation untouched");
  assert.equal(first.requestId, "req_1", "reconciliation still resolvable");
});

test("SM11 seat build failure keeps the mail queued with one notice and zero terminal work", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.orca.createSeatFail = true;
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "queued");
  assert.equal(f.mails.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline);
  assert.equal(f.mailNotices().length, 1);
  assert.match(f.mailNotices()[0].text, /席位暂不可用/);
  // Recovery: the seat builds and the mail flows on the next sweep.
  f.orca.createSeatFail = false;
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "sent");
  assert.equal(f.mailNotices().length, 1, "one seat notice only");
});

test("SM12 /mail-sessions lists scoped kind-chat sessions and /rebind session <n> writes the preference", async (t) => {
  const f = await smFixture(t);
  f.orca.mainWs = { worktreeId: "r::" + f.dir + "-main", workspacePath: f.dir + "-main" };
  f.orca.sessions = [
    { kind: "terminal", orcaSessionId: "t1", worktreeId: "r::" + f.dir, title: "1 终端" },
    { kind: "chat", orcaSessionId: "c-b", worktreeId: "r::" + f.dir + "-main", title: "2 续接工作", agent: "codex" },
    { kind: "chat", orcaSessionId: "c-a", worktreeId: "r::" + f.dir + "-main", title: "1 调研", agent: "codex" },
    { kind: "chat", orcaSessionId: "c-x", worktreeId: "r::other", title: "0 别处" },
  ];
  await f.runtime.incoming("p1", smEvent("m1", "/mail-sessions"));
  const listWire = f.dmWire().at(-1);
  assert.match(listWire.text, /可选的结构化会话/);
  assert.match(listWire.text, /1\. 「1 调研」/);
  assert.match(listWire.text, /2\. 「2 续接工作」/);
  assert.equal(f.project().bindingFollowPreferred, undefined);
  // Out of range: refused, nothing written.
  await f.runtime.incoming("p1", smEvent("m2", "/rebind session 3"));
  assert.equal(f.project().bindingFollowPreferred, undefined);
  await f.runtime.incoming("p1", smEvent("m3", "/rebind session 2"));
  const p = f.project();
  assert.equal(p.bindingFollowPreferred.kind, "session");
  assert.equal(p.bindingFollowPreferred.orcaSessionId, "c-b");
  assert.equal(p.bindingFollowPreferred.source, "command");
  assert.equal(p.bindingFollowDeputy, undefined);
  const setWire = f.dmWire().at(-1);
  assert.match(setWire.text, /设为首选会话/);
});

test("SM13 an explicit session preference clears a standing deputy and routes the next mail", async (t) => {
  const f = await smFixture(t);
  await f.store.transact((s) => {
    const p = s.projects.find((x) => x.id === "p1");
    p.bindingFollowDeputy = { forKind: "session", forHandle: null, orcaSessionId: "sess-1", since: 1 };
  });
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "sent");
  assert.equal(f.prompts.length, f.promptBaseline);
});

test("SM14 the seat never enters the binding candidate pool (no agentIdentity)", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const seat = f.orca.seats[0];
  assert.equal(seat.agentIdentity, null);
  // S1 view (the bound terminal is gone): candidates are qualified business
  // agents only. A seat row is structurally excluded (IDENTITIES filter).
  const view = observeBinding(
    { ...f.project(), terminalHandle: "term_gone" },
    [
      { handle: seat.handle, agentIdentity: null, connected: true, writable: true, orphaned: false, executionHostId: "local", worktreeId: f.project().worktreeId, worktreePath: f.dir },
    ],
    new Set(),
    { autoAllowed: true },
  );
  assert.equal(view.kind, "S1");
  assert.equal(
    view.candidates.length,
    0,
    "the agent-less seat must never be a candidate",
  );
});

// ---------------------------------------------------------------------------
// M1–M5 (independent-review must-fixes, /tmp/mof-review/report.md §7)
// ---------------------------------------------------------------------------

test("M1 quiet hours hold ordinary notifications but never session-mail traffic", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  // Production-shaped quiet settings (22–08); the fixture clock sits at
  // 04:00, inside the window.
  await f.store.transact((s) => {
    s.settings = { timezone: "UTC", quietStart: 22, quietEnd: 8 };
  });
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  assert.equal(row.status, "sent");
  const seat = f.orca.seats[0].handle;
  f.orca.inboxBySeat.set(seat, [replyFor(row)]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "answered");
  assert.equal(
    f.dmWire().length,
    1,
    "the protocol answer reaches the wire despite quiet hours",
  );
  // Control: an ordinary progress outbound is held by the same policy.
  await f.store.transact((s) => {
    s.messages.push({
      id: "ctrl-quiet-1",
      projectId: "p1",
      direction: "outbound",
      kind: "message",
      purpose: "progress",
      chatId: "dm",
      ownerChat: true,
      text: "例行通知",
      status: "queued",
      urgency: "normal",
      createdAt: f.clock(),
    });
  });
  await f.runtime.flushNow();
  const ctrl = f.store
    .snapshot()
    .messages.find((m) => m.id === "ctrl-quiet-1");
  assert.equal(ctrl.status, "queued", "ordinary notice held by quiet hours");
  assert.equal(f.dmWire().length, 1);
  // The timeout callback is interactive too: a second mail, still unanswered,
  // expires inside the window and its notice still goes out at once.
  await f.runtime.incoming("p1", smEvent("m2", "第二条"));
  assert.equal(f.mailRow().status, "sent");
  f.advance(SESSION_MAIL_TIMEOUT_MS + 1);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "expired");
  assert.equal(f.dmWire().length, 2, "timeout notice bypasses quiet hours");
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === "ctrl-quiet-1").status,
    "queued",
  );
  const state = f.store.snapshot();
  state.settings.dndUntil = f.clock() + 60_000;
  const project = state.projects[0];
  project.snoozedUntil = f.clock() + 60_000;
  for (const purpose of ["mail-reply", "mail-notice"])
    assert.equal(canNotify(state, project, "normal", f.clock(), purpose), true);
  assert.equal(canNotify(state, project, "normal", f.clock(), "progress"), false);
});

test("M2 recovers a crash-left sending row with or without the request ID on disk", async (t) => {
  for (const hasRequestId of [true, false]) {
    const f = await smFixture(t);
    await f.seedPreferred();
    await f.runtime.incoming("p1", smEvent("m1", "原始消息"));
    const sent = f.mailRow();
    await f.store.transact((s) => {
      const row = s.projects[0].sessionMail[0];
      row.status = "sending";
      delete row.sentMessageId;
      if (!hasRequestId) delete row.requestId;
    });
    f.orca.requests.set(sent.requestId, completedRequest(sent, "sm_crash_rcv"));
    await f.restart();
    assert.equal(f.mailRow().status, hasRequestId ? "sent" : "uncertain");
    assert.equal(f.mailRow().sentMessageId, hasRequestId ? "sm_crash_rcv" : undefined);
    if (!hasRequestId) assert.match(f.mailNotices()[0].text, /发送结果不明/);
    await f.runtime.flushNow();
    assert.equal(f.mails.length, 1, "no blind resend");
    assert.equal(f.mailNotices().length, hasRequestId ? 0 : 1);
  }
});

test("M3 uncertain tells the owner once right away and never blocks later independent mails", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.setSendOutcome("exploded");
  await f.runtime.incoming("p1", smEvent("m1", "第一条"));
  assert.equal(f.mailRows()[0].status, "uncertain");
  assert.equal(f.mailNotices().length, 1, "immediate honest notice");
  assert.match(f.mailNotices()[0].text, /发送结果不明/);
  assert.match(f.mailNotices()[0].text, /不会自动重发/);
  // The next independent mail flows in the SAME lane — no head-of-line block.
  f.setSendOutcome("ok");
  await f.runtime.incoming("p1", smEvent("m2", "第二条"));
  const rows = f.mailRows();
  assert.equal(rows[0].status, "uncertain", "the older mail stays kept");
  assert.equal(rows[1].status, "sent");
  assert.equal(f.mails.length, 2);
  assert.equal(f.mailNotices().length, 1, "notice deduped across sweeps");
  // The timeout bound settles BOTH mails; the wording must distinguish
  // never-confirmed (m1) from proven-sent (m2).
  f.advance(SESSION_MAIL_TIMEOUT_MS + 1);
  await f.runtime.flushNow();
  assert.equal(f.mailRows()[0].status, "expired");
  assert.equal(f.mailRows()[1].status, "expired");
  const notices = f.mailNotices();
  assert.equal(notices.length, 3);
  assert.match(notices[1].text, /未能确认消息是否送达/);
  assert.ok(!notices[1].text.includes("已把你的消息转交"));
  assert.match(notices[2].text, /已把你的消息转交/);
  assert.match(notices[2].text, /未收到按协议的回执/);
});

test("M4 after a seat replacement the older generation is still polled for its own anchors", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const first = f.mailRows()[0];
  const seat1 = first.seatHandle;
  assert.equal(seat1, "term_seat_1");
  // Seat 1 dies; the next mail builds epoch+1 on a new seat.
  f.orca.seats.shift();
  f.advance(1000);
  await f.runtime.incoming("p1", smEvent("m2", "第二条"));
  const second = f.mailRow();
  assert.equal(second.seatHandle, "term_seat_2");
  assert.equal(second.seatEpoch, 2);
  f.orca.inboxBySeat.set(second.seatHandle, [replyFor(first)]);
  f.orca.inboxBySeat.set(seat1, [
    replyFor(first, { fromHandle: "orca_session_id:other-project" }),
  ]);
  await f.runtime.flushNow();
  assert.equal(f.mailVotes().length, 0, "wrong seat and wrong session are isolated");
  // The protocol reply anchors to the OLD seat's inbox — the registry only
  // knows seat 2, yet polling must still read seat 1 and commit the answer.
  f.orca.inboxBySeat.set(seat1, [replyFor(first)]);
  await f.restart();
  const updated = f.mailRows().find((r) => r.id === first.id);
  assert.equal(updated.status, "answered", "old seat's anchored reply delivered");
  assert.equal(f.mailVotes().length, 1);
  assert.equal(f.dmWire().length, 1);
  assert.equal(
    f.mailRows().find((r) => r.id === second.id).status,
    "sent",
    "the new-generation mail is unaffected",
  );

  // Past the late-grace window an expired row stops driving polls entirely.
  const f2 = await smFixture(t);
  await f2.seedPreferred();
  await f2.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f2.mailRow();
  f2.advance(SESSION_MAIL_LATE_GRACE_MS + 1);
  await f2.runtime.flushNow();
  assert.equal(f2.mailRow().status, "expired");
  f2.orca.inboxBySeat.set(f2.orca.seats[0].handle, [replyFor(row)]);
  await f2.runtime.flushNow();
  assert.equal(f2.mailVotes().length, 0, "beyond grace nothing is matched");
});

test("M5 /rebind terminal rolls back to terminal reception at any binding health", async (t) => {
  const f = await smFixture(t);
  // A standing deputy plus a session preference: the rollback must clear
  // both, without touching the binding itself.
  await f.store.transact((s) => {
    const p = s.projects.find((x) => x.id === "p1");
    p.chatTargets = { dm: "another-target" };
    p.bindingFollowDeputy = {
      forKind: "session",
      forHandle: null,
      orcaSessionId: "sess-1",
      since: 1,
    };
  });
  await f.seedPreferred();
  await f.runtime.incoming(
    "p1",
    smEvent("unauthorized", "/rebind terminal", { actorId: "ou_other" }),
  );
  assert.equal(f.project().bindingFollowPreferred.kind, "session");
  await f.runtime.incoming("p1", smEvent("m1", "/rebind terminal"));
  const p = f.project();
  assert.equal(p.bindingFollowPreferred, undefined);
  assert.equal(p.bindingFollowDeputy, undefined);
  assert.equal(p.chatTargets.dm, "owner");
  assert.equal(p.terminalHandle, "term1", "the binding is untouched");
  const wire = f.dmWire().at(-1);
  assert.match(wire.text, /已回退到负责人终端接收/);
  assert.match(wire.text, /\/mail-sessions/);
  // The next business text routes to the terminal prompt again — zero mail.
  await f.runtime.incoming("p1", smEvent("m2", "请检查登录问题"));
  assert.equal(f.mailRows().length, 0);
  assert.equal(f.mails.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline + 1);
  assert.match(f.prompts.at(-1).text, /请检查登录问题/);
});

test("M5b re-committing the same terminal from the panel clears a session preference", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  const revision = f.project().bindingRevision ?? 0;
  const result = await f.runtime.rebind("p1", "term1");
  assert.notEqual(result?.status, "refused");
  const p = f.project();
  assert.equal(p.terminalHandle, "term1");
  assert.equal(
    p.bindingFollowPreferred,
    undefined,
    "the same-terminal panel rebind is an explicit terminal choice",
  );
  assert.equal(p.bindingRevision, revision + 1);
  // And the next business text goes to the terminal again. The panel rebind
  // itself adds its pre-existing bootstrap wake prompt (one extra).
  await f.runtime.incoming("p1", smEvent("m2", "请检查登录问题"));
  assert.equal(f.mailRows().length, 0);
  assert.equal(f.prompts.length, f.promptBaseline + 2);
  assert.match(f.prompts.at(-1).text, /请检查登录问题/);
});

test("M2 restart from disk reconciles a sending row and returns only its anchored reply once", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const sent = f.mailRow();
  await f.store.transact((s) => {
    const row = s.projects[0].sessionMail[0];
    row.status = "sending";
    delete row.sentMessageId;
  });
  f.orca.requests.set(sent.requestId, completedRequest(sent));
  f.orca.inboxBySeat.set(sent.seatHandle, [replyFor(sent)]);
  await f.restart();
  assert.equal(f.mailRow().status, "answered");
  assert.equal(f.mailRow().sentMessageId, sent.sentMessageId);
  await f.restart();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mails.length, 1);
  assert.equal(f.mailVotes().length, 1);
  assert.equal(f.dmWire().length, 1);
});

test("M3 a coded transport reset is unknown, and cannot claim delivery or failure", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.setSendOutcome("reset");
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  assert.equal(f.mailRow().status, "uncertain");
  assert.match(f.mailNotices()[0].text, /发送结果不明/);
  assert.doesNotMatch(f.mailNotices()[0].text, /回执仍会转回/);
  await f.restart();
  assert.equal(f.mails.length, 1);
  assert.equal(f.mailNotices().length, 1);
});

test("M5 rollback stops an unsent pending mail when the seat becomes available again", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.orca.createSeatFail = true;
  await f.runtime.incoming("p1", smEvent("m1", "原会话专用"));
  assert.equal(f.mailRow().status, "queued");
  await f.runtime.incoming("p1", smEvent("m2", "/rebind terminal"));
  f.orca.createSeatFail = false;
  await f.restart();
  await f.runtime.incoming("p1", smEvent("m3", "回退后的消息"));
  assert.equal(f.mailRow().status, "stale");
  assert.equal(f.mails.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline + 1);
  assert.match(f.prompts.at(-1).text, /回退后的消息/);
});

test("M5 rollback while the reply outbox is offline stops the pending reply on restart", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  f.runtime.connections.clear();
  f.orca.inboxBySeat.set(row.seatHandle, [replyFor(row)]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "reply-received");
  assert.equal(f.mailVotes()[0].status, "queued");
  await f.runtime.incoming("p1", smEvent("m2", "/rebind terminal"));
  await f.restart();
  assert.equal(f.mailVotes()[0].status, "cancelled");
  assert.equal(f.mailRow().status, "stale");
  assert.doesNotMatch(f.dmWire().map((m) => m.text).join("\n"), /已完成处理/);
});

test("M4 delayed reply and notice stay private if the Feishu app changes before restart", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "问"));
  const row = f.mailRow();
  f.runtime.connections.clear();
  f.orca.inboxBySeat.set(row.seatHandle, [replyFor(row)]);
  await f.runtime.flushNow();
  f.setSendOutcome("exploded");
  await f.runtime.incoming("p1", smEvent("m2", "原应用的私聊"));
  assert.equal(f.mailVotes()[0].status, "queued");
  await f.store.transact((s) => {
    s.projects[0].appId = "cli_other";
  });
  await f.restart();
  assert.equal(f.mailVotes()[0].status, "cancelled");
  assert.equal(f.mailNotices()[0].status, "cancelled");
  assert.equal(f.dmWire().length, 0);
});

test("authority: revoked workspace with the same chat ID blocks new sources and old replies", async (t) => {
  const f = await smFixture(t);
  const main = {
    worktreeId: f.project().worktreeId + "-main",
    workspacePath: f.dir + "-main",
  };
  f.orca.mainWs = main;
  f.orca.sessions = [{
    kind: "chat", worktreeId: main.worktreeId, orcaSessionId: "scope-session",
    agent: "codex", title: "scope test",
  }];
  await f.runtime.incoming("p1", smEvent("list", "/mail-sessions"));
  assert.match(f.dmWire().at(-1).text, /scope test/);
  await f.runtime.incoming("p1", smEvent("pick", "/rebind session 1"));
  await f.runtime.incoming("p1", smEvent("valid", "authorized"));
  const valid = f.mailRow();
  f.orca.inboxBySeat.set(valid.seatHandle, [replyFor(valid)]);
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "answered");

  await f.runtime.incoming("p1", smEvent("pending", "previously authorized"));
  const old = f.mailRow();
  f.orca.mainWs = null;
  await f.runtime.incoming("p1", smEvent("list-changed", "/mail-sessions"));
  assert.match(f.dmWire().at(-1).text, /没有可验证的结构化会话/);
  const beforeWire = f.dmWire().length;
  await f.runtime.incoming("p1", smEvent("revoked", "private new source"));
  f.orca.inboxBySeat.set(old.seatHandle, [replyFor(old)]);
  await f.runtime.flushNow();
  assert.deepEqual(f.mailRows().map((row) => row.status), ["answered", "stale", "stale"]);
  assert.equal(f.mailRow().sourceMessageId, "revoked");
  assert.equal(f.mailRow().text, "private new source");
  assert.equal(f.mailRow().staleReason, "authorization-unverified");
  assert.equal(f.mails.length, 2);
  assert.equal(f.dmWire().length, beforeWire);
  assert.equal(f.mailVotes().length, 1);
  assert.equal(f.prompts.length, f.promptBaseline);

  f.orca.mainWs = main;
  await f.restart();
  await f.runtime.incoming("p1", smEvent("revoked", "private new source"));
  assert.equal(f.mails.length, 2);
  assert.equal(f.mailVotes().length, 1);
  assert.equal(f.dmWire().length, beforeWire);
});

test("authority: changing owner during selection cannot write or confirm the selection", async (t) => {
  const f = await smFixture(t);
  f.orca.sessions = [{
    kind: "chat", worktreeId: f.project().worktreeId,
    orcaSessionId: "scope-session", title: "scope test", agent: "codex",
  }];
  f.orca.beforeSessions = () => f.store.transact((s) => {
    s.projects[0].ownerId = "ou_new";
  });
  await f.runtime.incoming("p1", smEvent("pick", "/rebind session 1"));
  assert.equal(f.project().bindingFollowPreferred, undefined);
  assert.equal(f.dmWire().length, 0);
});

test("authority: rollback and reselecting the same chat does not revive its old reply", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("old", "old selection"));
  const old = f.mailRow();
  await f.runtime.incoming("p1", smEvent("rollback", "/rebind terminal"));
  await f.runtime.incoming("p1", smEvent("reselect", "/rebind session 1"));
  assert.notEqual(f.project().bindingFollowPreferred.selectionId, old.selectionId);
  f.orca.inboxBySeat.set(old.seatHandle, [replyFor(old)]);
  await f.restart();
  assert.equal(f.mailRow().status, "stale");
  assert.equal(f.mailRow().staleReason, "selection-changed");
  assert.equal(f.mailVotes().length, 0);
  await f.runtime.incoming("p1", smEvent("new", "new selection"));
  assert.equal(f.mailRow().status, "sent");
  assert.equal(f.mails.length, 2);
});

test("authority: a retired ordinary callback cannot pin a source to a replacement app", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  const old = f.descriptors.at(-1);
  await f.store.transact((s) => { s.projects[0].appId = "cli_new"; });
  await f.runtime.connectNow("p1");
  assert.equal(f.descriptors.at(-1).appId, "cli_new");
  assert.equal(
    (await old.onMessage(smEvent("old-app", "old app callback"))).status,
    "ignored",
  );
  assert.equal(f.mailRows().length, 0);
  await f.descriptors.at(-1).onMessage(smEvent("new-app", "new app callback"));
  assert.equal(f.mailRow().status, "stale", "a replacement app needs its own selection");
  assert.equal(f.mails.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline);
});

test("authority: seat generation or original source changed after the send claim", async (t) => {
  for (const drift of ["seat", "source", "workspace"]) {
    const f = await smFixture(t);
    await f.seedPreferred();
    f.orca.beforeTerminals = async () => {
      if (f.mailRow()?.status !== "sending") return;
      f.orca.beforeTerminals = undefined;
      if (drift === "workspace") {
        f.orca.sessions[0].worktreeId = f.project().worktreeId + "-outside";
        return;
      }
      await f.store.transact((s) => {
        if (drift === "seat") ++s.sessionMailSeats[0].epoch;
        else s.messages.find((message) => message.id === f.mailRow().inboundId)
          .source.chatId = "other-chat";
      });
    };
    await f.runtime.incoming("p1", smEvent("m1", "private body"));
    assert.equal(f.mailRow().status, "stale", drift);
    assert.equal(f.mails.length, 0, drift);
    assert.equal(f.prompts.length, f.promptBaseline, drift);
  }
});

test("authority: revocation while the seat inbox is in flight blocks reply booking", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  await f.runtime.incoming("p1", smEvent("m1", "question"));
  const sent = f.mailRow();
  f.orca.inboxBySeat.set(sent.seatHandle, [replyFor(sent)]);
  f.orca.beforeInbox = () => {
    f.orca.sessions = [];
  };
  await f.runtime.flushNow();
  assert.equal(f.mailRow().status, "stale");
  assert.equal(f.mailRow().replyEvidence.revoked, true);
  assert.equal(f.mailVotes().length, 0);
  assert.equal(f.dmWire().length, 0);
});

test("authority: missing workspace evidence holds new sources permanently", async (t) => {
  const f = await smFixture(t);
  await f.seedPreferred();
  f.orca.beforeWorkspace = () => { throw new Error("inventory offline"); };
  await f.runtime.incoming("p1", smEvent("m1", "retain me locally"));
  assert.equal(f.mailRow().status, "stale");
  assert.equal(f.mailRow().text, "retain me locally");
  f.orca.beforeWorkspace = undefined;
  await f.restart();
  await f.runtime.incoming("p1", smEvent("m1", "retain me locally"));
  assert.equal(f.mails.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline);
});

test("authority: a booked reply is checked after its durable wire claim", async (t) => {
  for (const drift of ["scope", "seat", "reply"]) {
    const f = await smFixture(t);
    await f.seedPreferred();
    await f.runtime.incoming("p1", smEvent("m1", "question"));
    const sent = f.mailRow();
    const transport = f.runtime.connections.get("p1");
    f.runtime.connections.clear();
    f.orca.inboxBySeat.set(sent.seatHandle, [replyFor(sent)]);
    await f.runtime.flushNow();
    assert.equal(f.mailRow().status, "reply-received");
    f.orca.beforeTerminals = async () => {
      if (f.mailVotes()[0].status !== "sending") return;
      f.orca.beforeTerminals = undefined;
      if (drift === "scope") f.orca.sessions = [];
      if (drift === "seat") f.orca.seats[0].agentIdentity = "agent-now";
      if (drift === "reply") await f.store.transact((s) => {
        s.messages.find((message) => message.id === f.mailVotes()[0].id).text =
          "changed after booking";
      });
    };
    f.runtime.connections.set("p1", transport);
    await Promise.all([f.runtime.flushNow(), f.runtime.flushNow()]);
    assert.equal(f.mailVotes()[0].status, "cancelled", drift);
    assert.equal(f.mailRow().status, "stale", drift);
    assert.equal(f.dmWire().length, 0, drift);
  }
});

test("acceptance: the owner binds one existing chat by address and its one reply returns to the original DM", async (t) => {
  const f = await smFixture(t);
  const main = {
    worktreeId: f.project().worktreeId + "-main",
    workspacePath: f.dir + "-main",
  };
  const target = "8b267bfd-0a82-4a35-b7bc-d7cfb76661d3";
  const other = "a102160a-9630-4717-adc0-a0503d40e6a6";
  f.orca.mainWs = main;
  f.orca.sessions = [
    { kind: "chat", orcaSessionId: target, worktreeId: main.worktreeId, title: "A", agent: "codex" },
    { kind: "chat", orcaSessionId: other, worktreeId: main.worktreeId, title: "B", agent: "codex" },
  ];
  const receive = (messageId, text, eventId = messageId, actorId = "ou_owner") =>
    f.descriptors.at(-1).onMessage(parseFeishuInbound({
      event_id: eventId,
      sender: { sender_type: "user", sender_id: { open_id: actorId } },
      message: {
        message_id: messageId, chat_id: "dm", chat_type: "p2p",
        message_type: "text", content: JSON.stringify({ text }),
      },
    }, "ou_fixture_bot"));
  const command = `/rebind session orca_session_id:${target}`;
  await receive("list", "/mail-sessions");
  assert.ok(f.dmWire().at(-1).text.includes(command));
  f.orca.sessions[0].title = "Z"; // That conversation no longer sorts first.
  await receive("wrong-owner", command, "wrong-owner", "ou_other");
  assert.equal(f.project().bindingFollowPreferred, undefined);
  await receive("bind", command);
  const selection = f.project().bindingFollowPreferred;
  assert.equal(selection.orcaSessionId, target);
  assert.match(f.dmWire().at(-1).text, /本人在该 Orca 聊天中/);
  assert.equal(f.mails.length, 0);
  assert.equal(f.orca.seats.length, 0);

  assert.equal((await receive("source", "合成业务")).status, "received");
  assert.equal((await receive("source", "合成业务", "retry-source")).status, "duplicate");
  const row = f.mailRow();
  assert.equal(row.status, "sent");
  assert.equal(f.mails[0].toSessionId, target);
  await receive("bind-again", command);
  assert.equal(f.project().bindingFollowPreferred.selectionId, selection.selectionId);
  assert.equal(f.mailRow().status, "sent");

  const hostFrames = [];
  const adapter = new OrcaAdapter({
    run: async (_executable, args) => {
      assert.equal(args[args.indexOf("--terminal") + 1], row.seatHandle);
      return { stdout: JSON.stringify({ ok: true, result: { messages: hostFrames } }) };
    },
  });
  const hostReply = {
    id: "host-reply", thread_id: row.sentMessageId,
    from_handle: `orca_session_id:${target}`, to_handle: row.seatHandle,
    body: "可信原信回执",
  };
  hostFrames.push(
    { ...hostReply, id: "wrong-thread", thread_id: "other-message" },
    { ...hostReply, id: "wrong-author", from_handle: `orca_session_id:${other}` },
    { ...hostReply, id: "wrong-seat", to_handle: "other-seat" },
  );
  f.orca.inboxBySeat.set(row.seatHandle, await adapter.sessionInbox(row.seatHandle));
  await f.runtime.flushNow();
  assert.equal(f.mailVotes().length, 0);
  hostFrames.push(hostReply);
  f.orca.inboxBySeat.set(row.seatHandle, await adapter.sessionInbox(row.seatHandle));
  await f.restart();
  await Promise.all([f.runtime.flushNow(), f.runtime.flushNow()]);
  assert.equal(f.mailRow().status, "answered");
  assert.equal(f.mailRow().replyEvidence.replyMessageId, hostReply.id);
  assert.equal(f.mailVotes().length, 1);
  const delivered = f.sent.filter((message) => message.text.startsWith(hostReply.body));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].receiveId, "dm");
  assert.equal(delivered[0].uuid, f.mailVotes()[0].id);
  assert.equal(f.mailRow().answerOutboundMessageId, f.mailVotes()[0].externalId);
  assert.equal(f.mails.length, 1);
  assert.equal(f.prompts.length, f.promptBaseline);
  assert.equal(f.commands.length, 0);
});

test("acceptance: an unavailable address is refused without creating a seat or forwarding the command", async (t) => {
  const f = await smFixture(t);
  f.orca.sessions = [{
    kind: "chat", orcaSessionId: "current", worktreeId: f.project().worktreeId,
    title: "可选会话", agent: "codex",
  }];
  await f.runtime.incoming("p1", smEvent("bind", "/rebind session orca_session_id:retired"));
  assert.equal(f.project().bindingFollowPreferred, undefined);
  assert.match(f.dmWire().at(-1).text, /不可见/);
  await f.store.transact((state) => state.projects[0].allowedChatIds.push("group-dm"));
  const group = { chatType: "group", chatId: "group-dm", mentionedBot: true };
  await f.runtime.incoming("p1", smEvent("group-list", "/mail-sessions", group));
  assert.doesNotMatch(f.sent.at(-1).text, /orca_session_id:current/);
  await f.runtime.incoming(
    "p1", smEvent("group-bind", "/rebind session orca_session_id:current", group),
  );
  assert.equal(f.project().bindingFollowPreferred, undefined);
  assert.equal(f.mails.length, 0);
  assert.equal(f.orca.seats.length, 0);
  assert.equal(f.prompts.length, f.promptBaseline);
  assert.equal(f.commands.length, 0);
});
