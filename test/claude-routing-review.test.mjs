// Independent review regression for e48c249..855a67a (Claude private-chat
// route, node 4). Every test drives the normal activatePlugin entry (source or
// CINGCING_CLAUDE_TEST_ENTRY package build) with the real Claude Code 2.1.81
// CLI, the isolated loopback model and a Feishu stand-in. Nothing reaches the
// live gateway or Feishu.
//
// A/B contract for the implementer's revision:
// - "REVIEW-FACT" tests pin down what the reviewed commits actually do. The
//   defect ones (S1, S1b, S2, S3, S4, S7, bad selection, B1) PASS on 855a67a,
//   which means the defect is reproduced; each names the production
//   expectation that the revision must satisfy, and once it does, the
//   matching FACT assertions are expected to fail and should be replaced by
//   the "desired" test. The verified ones (owner/chat binding, cross-project,
//   lost receipt, S5, S6, S7 control) record correct or benign behavior and
//   must keep passing.
// - "REVIEW ... desired" tests (todo) state that expectation: they fail on
//   855a67a without failing the run, and must pass once the todo flag is
//   removed. S4: after re-enabling, new sources are served or handed to the
//   ordinary path. S3: a group/other-writable or foreign-owned selection is
//   refused. S1/S2: a stopped or crashed writer is released only after its
//   exit is confirmed, old claims and unknown turns stay, new sources are
//   served. S7: a replaced sender does not strand a reply or drop sources.
//   Bad selection: only the affected project's private chat is affected;
//   other projects keep serving. B1: the atomic composition composes a
//   reviewed selection.
// - S5: an SDK-internal reconnect during a turn (same connection object and
//   generation, the only disconnect the route can see in its non-atomic home)
//   keeps the claim and the reply. S6: pausing with a turn in flight settles
//   the stop with a confirmed exit receipt; the queued source is blocked on
//   855a67a and ignored unclaimed on 0db4312 (node 3); nothing new is
//   claimed while paused; re-enabling without a reload leaves the route
//   retired and the ordinary path serves, with a reload S4 applies. S7: a
//   runtime connection replacement (sender generation change) with a turn in
//   flight strands the completed reply, drops the queued source and the next
//   source, and the following one starts a new session; idle, it costs
//   nothing (control).
// - 501db7c answers the ingress callback with { status } only and reports
//   every settled operation (including a redelivery's "duplicate") through
//   the route's observer; the harness merges this operation's record into the
//   result so the same assertions read on every reviewed commit. B1 then
//   pins the remaining packaging gap: the release entry forwards
//   site.managedClaudeRouting, but the staging script produces none.
// - Run: node --test test/claude-routing-review.test.mjs (source) and
//   CINGCING_CLAUDE_TEST_ENTRY=dist/cingcing/main.mjs node --test ... (package).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { FeishuConnection } from "../src/feishu.mjs";

const { activatePlugin } = await import(
  process.env.CINGCING_CLAUDE_TEST_ENTRY
    ? pathToFileURL(process.env.CINGCING_CLAUDE_TEST_ENTRY).href
    : "../src/main.mjs",
);
const crashWorker = new URL("./fixtures/claude-crash-worker.mjs", import.meta.url);

const claudeExecutable = await (async () => {
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const needsClaude = claudeExecutable ? false : "Claude Code 2.1.81 is not installed";
// The tree under test: d2ecae2 (DeepSeek's variant, kept apart from the
// implementer's lineage) certifies the ledger's identity inside the ledger and
// wraps the ordinary entry's composition in a try/catch; the Claude lineage
// (… 86f615a, 6f68d71) has neither.
const CERT = typeof ConversationStore.prototype.certifyClaudeLedgerIdentity === "function";
// 6427ce5: the stop a retired binding runs keeps the enrollment (no lifecycle
// row, no local disable). Until then — 855a67a … 6f68d71, d2ecae2 alike — a
// pause (or a handover's withdrawal) revoked it and every later source of the
// project was claimed and ignored. S1, S1b, S4 and S6 branch on this.
const RETAIN = /controller\.stop\(\{ enrollmentId, reason: "revoked" \}, true\)/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
// An Anthropic Messages SSE text peer whose reply the test may hold: the HTTP
// call stays pending until the returned promise settles, or forever when it
// resolves to null (a turn in flight at the model). Kept here because the
// 855a67a scripts/claude-validation/model.mjs does not await an async reply,
// so a gate through it would not hold on every reviewed commit.
async function gatedModel(reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      const block = await reply(body);
      if (!block) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type, fields) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      send("message_start", {
        message: {
          id: "msg_" + randomUUID(),
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 0 },
        },
      });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } });
      send("message_stop", {});
      res.end();
    } catch (error) {
      res.destroy(error);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    requests,
    endpoint: "http://127.0.0.1:" + server.address().port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
const profile = (executable, endpoint) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract,
  endpoint,
});
const binding = { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" };
const reply = (body) => {
  const wire = JSON.stringify(body.messages);
  if (wire.includes("CRASH-INFLIGHT")) return null; // pending until the CLI is killed
  const word = "WORD-" + (/WORD-([0-9a-z]+)/i.exec(wire)?.[1] ?? "none");
  return { type: "text", text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + word };
};
// Feishu message ids unique per test run.
let serial = 0;
const messageIds = () => {
  const run = process.pid.toString(36) + (serial++).toString(36);
  return (n) => "om_r" + run + "_" + n;
};
const exited = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
};
async function waitUntil(predicate, what, ms = 30000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const text = (request) => JSON.parse(request.data.content).text;

async function seed(dir) {
  const workspace = join(dir, "private"),
    other = join(dir, "other");
  await Promise.all([mkdir(workspace), mkdir(other)]);
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const project = (id, name, workspacePath, appId, ownerId, terminal) =>
    createProject({
      id,
      name,
      workspacePath,
      worktreeId: id + "-worktree",
      terminalHandle: id + "-terminal",
      appId,
      ownerId,
      allowedChatIds: [],
      defaultTarget: "dm-agent",
      targets: [
        {
          id: "dm-agent",
          label: "私聊对象",
          workspacePath,
          worktreeId: id + "-dm-worktree",
          terminalHandle: terminal,
          harness: "codex",
        },
      ],
      bootstrapStatus: "delivered",
      introductionEstablished: true,
    });
  await store.transact((s) => {
    s.projects.push(
      project("p", "Project", workspace, "cli_fixture", "ou_owner", "dm-terminal"),
      project("q", "Other", other, "cli_other", "ou_other", "other-terminal"),
    );
  });
  await store.drain();
  return { workspace, other };
}

// A wrapper that delays `--version`, and therefore the session open, so the
// executor's open is observably pending while the audience is removed. Every
// invocation appends its pid (kept across exec) so the test can confirm the
// physical processes are gone.
async function slowExecutable(dir, seconds) {
  const path = join(dir, "claude-slow");
  await writeFile(
    path,
    `#!/bin/sh\necho $$ >> ${JSON.stringify(join(dir, "claude-slow.pids"))}\nsleep ${seconds}\nexec ${JSON.stringify(claudeExecutable)} "$@"\n`,
    { mode: 0o700 },
  );
  return path;
}
const slowPids = async (dir) =>
  (await readFile(join(dir, "claude-slow.pids"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map(Number);
// The delayed open cannot continue before its --version wrapper exits. The
// executor then refuses the launch child and kills it within the same turn
// (before it runs a line, so it never appends a pid); the grace lets those
// events flush before the test reads the ledger or reloads.
async function settleDelayedOpen(dir) {
  await waitUntil(async () => {
    const pids = await slowPids(dir);
    return pids.length >= 1 && pids.every(exited);
  }, "the delayed open to settle", 60000);
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

const sdkStandIn = (outbound, handlers, { loseSendReceipt = false, sockets = new Map() } = {}) => ({
  AppType: { SelfBuild: 0 },
  Client: class {
    constructor({ appId }) {
      this.appId = appId;
    }
    request = async () => ({ code: 0, bot: { open_id: "ou_bot_" + this.appId } });
    im = {
      message: {
        create: async (request) => {
          // Feishu accepted and persisted the message; only the response was
          // lost. This is a committed send with an unknown result.
          if (loseSendReceipt) throw new Error("socket hang up");
          outbound.push({ ...request, appId: this.appId });
          return { code: 0, data: { message_id: "om_out" + (outbound.length + (loseSendReceipt ? 1 : 0)) } };
        },
      },
    };
  },
  EventDispatcher: class {
    register(map) {
      this.handlers = map;
      return this;
    }
  },
  WSClient: class {
    constructor(options) {
      this.options = options;
    }
    async start({ eventDispatcher }) {
      handlers.set(this.options.appId, eventDispatcher.handlers);
      sockets.set(this.options.appId, [...(sockets.get(this.options.appId) ?? []), this]);
      this.options.onReady();
    }
    close() {}
  },
});

async function harness(t, options = {}) {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "cingcing-claude-review-")));
  if (!options.dir) await seed(dir);
  const model = options.model ?? (await gatedModel(reply));
  const executable = options.openDelaySeconds
    ? await slowExecutable(dir, options.openDelaySeconds)
    : claudeExecutable;
  const selection = options.selection ?? {
    projects: options.projects ?? [{ ...binding }],
    profile: profile(executable, model.endpoint),
  };
  if (options.file) {
    const path = join(dir, "claude-routing.json");
    await writeFile(path, JSON.stringify(selection), { mode: 0o600 });
    if (options.selectionMode !== undefined) await chmod(path, options.selectionMode);
  }
  const outbound = [],
    privateInputs = [],
    handlers = new Map(),
    sockets = new Map(),
    observed = new Map(),
    events = [];
  const sdk = sdkStandIn(outbound, handlers, { loseSendReceipt: options.loseSendReceipt, sockets });
  const dispose = () => ({ dispose() {} });
  const host = {
    host: {
      has: () => true,
      call: async (name, input) =>
        name === "secrets.get" && ["app:p", "app:q"].includes(input.key)
          ? { value: "fixture-local-only" }
          : {},
    },
    panels: { handle: dispose, post() {} },
    commands: { register: dispose },
    events: { on: dispose },
  };
  const activateOptions = {
    stateDirectory: dir,
    orca: {
      send: async (p, body) => {
        privateInputs.push({ terminal: p.terminalHandle, text: body });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: (config) =>
      new FeishuConnection({
        ...config,
        sdk,
        onMessage: (event, context) =>
          observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
      }),
    ...(options.file
      ? {}
      : { claudeRouting: { ...selection, observe: (record) => events.push({ ...record }) } }),
  };
  // Registered before activation so a refused selection still releases the
  // model and the temporary directory. node:test runs after hooks in
  // registration order, so a caller that owns dir/model (crash scenarios)
  // passes options.cleanup to release them after the instance is closed.
  let instance;
  t.after(async () => {
    try {
      await instance?.close();
    } finally {
      if (!options.model) await model.close();
      if (!options.dir) await rm(dir, { recursive: true, force: true });
      await options.cleanup?.();
    }
  });
  instance = await activatePlugin(host, activateOptions);
  await instance.recovery;
  assert.deepEqual([...handlers.keys()].sort(), ["cli_fixture", "cli_other"], "both applications connected");
  const receive = async (
    messageId,
    body,
    { chat = "oc_dm", type = "p2p", app = "cli_fixture", actor = "ou_owner", eventId = "evt_" + messageId } = {},
  ) => {
    observed.delete(app);
    const before = events.length;
    handlers.get(app)["im.message.receive_v1"](
      {
        event_id: eventId,
        app_id: app,
        sender: { sender_type: "user", sender_id: { open_id: actor } },
        message: {
          message_id: messageId,
          chat_id: chat,
          chat_type: type,
          message_type: "text",
          content: JSON.stringify({ text: body }),
        },
      },
      {},
    );
    await Promise.resolve();
    const result = await observed.get(app);
    // 501db7c answers the ingress with { status } only and reports every
    // settled operation through the observer (synchronously, before the ingress
    // promise resolves); merge this operation's record into the result. A
    // redelivery answered while the first copy is in flight reports its own
    // { status: "duplicate" } record under the same message id, so match the
    // status too and take the latest.
    const settled = events
      .slice(before)
      .findLast(
        (e) => e.kind === "settled" && e.messageId === messageId && e.status === result?.status,
      );
    if (!settled) return result;
    const { kind, projectId, messageId: settledId, ...turn } = settled;
    return { ...turn, ...result };
  };
  const setProjectStatus = (id, status) =>
    instance.store.transact((s) => {
      s.projects.find((p) => p.id === id).status = status;
    });
  // The SDK reconnects on its own: same connection object and generation,
  // ingress paused between the two callbacks, replies go over REST.
  const reconnect = async (app = "cli_fixture") => {
    const socket = sockets.get(app).at(-1);
    await socket.options.onReconnecting();
    await socket.options.onReconnected();
  };
  const reopen = async () => {
    await instance.close();
    instance = await activatePlugin(host, activateOptions);
    await instance.recovery;
  };
  // Close while capturing the plugin's own stderr lines, then reactivate.
  const closeWithLog = async () => {
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(" "));
    try {
      await instance.close();
    } finally {
      console.error = original;
    }
    return logged.join("\n");
  };
  const reactivate = async () => {
    instance = await activatePlugin(host, activateOptions);
    await instance.recovery;
  };
  const ledgerPath = join(dir, "managed-claude.sqlite");
  const ledger = async () => {
    if (!existsSync(ledgerPath)) return null;
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    try {
      return {
        claims: rows("SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at"),
        sessions: rows("SELECT provider, provider_session AS providerSession, state FROM owned_sessions"),
        turns: rows("SELECT status, provider_turn AS providerTurn, input_seq AS seq FROM managed_turns ORDER BY input_seq"),
        dispatches: rows("SELECT launch, session, code FROM managed_dispatches ORDER BY rowid"),
        receipts: rows(
          `SELECT y.external_message_id AS externalId, y.state, c.agent FROM managed_deliveries y
           JOIN managed_outbox o ON y.outbox_id=o.id JOIN conversations c ON c.id=o.conversation ORDER BY o.seq`,
        ),
        launches: rows("SELECT state, code FROM managed_launches ORDER BY rowid"),
        processes: rows("SELECT launch, role, pid, exit_receipt AS exitReceipt FROM managed_processes ORDER BY rowid"),
        reservations: rows("SELECT workspace, launch FROM managed_workspace_reservations"),
        enrollments: rows("SELECT id, owner, workspace FROM managed_enrollments"),
        lifecycle: rows("SELECT enrollment, state, reason FROM managed_enrollment_lifecycle"),
        outbox: rows("SELECT status FROM managed_outbox ORDER BY seq").map((r) => r.status),
      };
    } finally {
      db.close();
    }
  };
  return {
    dir,
    model,
    outbound,
    outboundText: () => outbound.map(text),
    privateInputs,
    events,
    receive,
    setProjectStatus,
    reconnect,
    reopen,
    reactivate,
    closeWithLog,
    ledger,
    ledgerPath,
    get instance() {
      return instance;
    },
  };
}

const blocked = (result) =>
  assert.deepEqual(result, {
    status: "received",
    delivery: "none",
    state: "blocked",
    code: result.code,
    dispatchId: result.dispatchId,
  });

test(
  `REVIEW-FACT S1: pausing while the session open is pending blocks the owner's text with session_conflict and orphans the launch without process evidence; the workspace stays reserved until the next shutdown settles it${RETAIN ? " (6427ce5) — the enrollment stays, and once that shutdown released the workspace the owner's new sources are served, again after another reload" : " (855a67a … 6f68d71); the enrollment revoked by the pause stays revoked and every later source is claimed and ignored"}`,
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t, { openDelaySeconds: 6 });
    const id = messageIds();
    const pending = h.receive(id(1), "Remember WORD-s1. Reply OK.");
    // The audience is removed while `--version`, and therefore the open, is
    // still running: no launch has been observed yet.
    assert.equal(h.events.filter((e) => e.kind === "open").length, 0);
    await h.setProjectStatus("p", "paused");
    // The owner's text was claimed and is blocked with session_conflict: no
    // reply, no ordinary path, no owner feedback.
    const result = await pending;
    blocked(result);
    assert.equal(result.code, "session_conflict");
    assert.equal(h.outbound.length, 0);
    assert.equal(h.privateInputs.length, 0);
    // Let the delayed open settle: --version resolves first, then the launch
    // child is refused by the orphaned launch before it is ever recorded, so
    // no "open" is observed and no exit receipt exists.
    await settleDelayedOpen(h.dir);
    // (501db7c also reports the blocked turn itself as a "settled" record.)
    assert.deepEqual(h.events.filter((e) => e.kind !== "settled"), []);
    // A redelivery of the same source never reaches the ordinary path.
    assert.equal((await h.receive(id(1), "Remember WORD-s1. Reply OK.", { eventId: "evt_again" })).status, "ignored");
    assert.equal(h.privateInputs.length, 0);
    const paused = await h.ledger();
    console.log("S1 ledger after the pause:", JSON.stringify(paused));
    assert.deepEqual(paused.claims.map((r) => r.messageId), [id(1)]);
    assert.deepEqual(paused.dispatches, [{ launch: null, session: null, code: "session_conflict" }]);
    assert.deepEqual(paused.launches, [{ state: "orphaned", code: "close_unconfirmed" }]);
    // No process row, no exit receipt: the cleanup ran while the open was
    // pending, so it kept the reservation without physical evidence.
    assert.deepEqual(paused.processes, []);
    assert.deepEqual(paused.turns, []);
    assert.deepEqual(paused.sessions, []);
    assert.deepEqual(
      paused.lifecycle.map((r) => [r.state, r.reason]),
      RETAIN ? [] : [["revoked", "revoked"]],
    );
    assert.equal(paused.reservations.length, 1);
    assert.equal(paused.reservations[0].workspace, await realpath(join(h.dir, "private")));
    // The worker reports healthy the whole time: nothing surfaces the stall.
    assert.equal(h.instance.store.snapshot().worker.status, "ready");
    // Re-enable and reload. The orphaned launch is only settled by that
    // shutdown, once the late open has settled: the workspace is released
    // then.
    await h.setProjectStatus("p", "active");
    await h.reopen();
    assert.equal((await h.receive(id(1), "Remember WORD-s1. Reply OK.", { eventId: "evt_after" })).status, "duplicate");
    const later = await h.receive(id(2), "new source after the pending-open pause");
    if (RETAIN) {
      // 6427ce5: the enrollment the pause kept is the one the reload binds;
      // with the workspace released the new source turns and is answered.
      assert.equal(later.delivery, "sent", JSON.stringify(later));
      const after = await h.ledger();
      console.log("S1 ledger after re-enable and reload:", JSON.stringify(after));
      assert.equal(h.privateInputs.length, 0);
      assert.equal(h.outbound.length, 1);
      // The orphaned launch is settled as stopped (still without process
      // evidence), the reload's own launch is active and holds the workspace
      // it released.
      assert.deepEqual(after.launches, [
        { state: "stopped", code: "close_unconfirmed" },
        { state: "active", code: null },
      ]);
      assert.equal(after.reservations.length, 1);
      assert.equal(after.reservations[0].launch, after.dispatches[1].launch);
      assert.deepEqual(after.dispatches.map((r) => r.code), ["session_conflict", null]);
      assert.deepEqual(after.claims.map((r) => r.messageId), [id(1), id(2)]);
      assert.deepEqual(after.lifecycle, []);
      assert.equal(h.instance.store.snapshot().worker.status, "ready");
      await h.reopen();
      assert.equal((await h.receive(id(3), "served after another reload")).delivery, "sent");
      assert.equal(h.privateInputs.length, 0);
      assert.equal(h.outbound.length, 2);
      return;
    }
    // The new source is claimed, then the revoked enrollment (one per project
    // conversation, deterministic approval) refuses it. The owner's text is
    // ignored: no reply, no ordinary path, no feedback (see S4).
    assert.deepEqual(later, { status: "ignored" });
    const after = await h.ledger();
    console.log("S1 ledger after re-enable and reload:", JSON.stringify(after));
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.outbound.length, 0);
    assert.deepEqual(after.launches, [{ state: "stopped", code: "close_unconfirmed" }]);
    assert.equal(after.reservations.length, 0);
    assert.deepEqual(after.dispatches.map((r) => r.code), ["session_conflict"]);
    assert.deepEqual(after.claims.map((r) => r.messageId), [id(1), id(2)]);
    assert.deepEqual(after.lifecycle.map((r) => [r.state, r.reason]), [["revoked", "revoked"]]);
    assert.equal(h.instance.store.snapshot().worker.status, "ready");
    // Another reload changes nothing.
    await h.reopen();
    assert.deepEqual(await h.receive(id(3), "still ignored after another reload"), { status: "ignored" });
    assert.equal(h.privateInputs.length, 0);
  },
);

test(
  `REVIEW-FACT S1b: a reload while the open is still pending reports an unconfirmed shutdown and keeps the orphaned reservation across activations${RETAIN ? "; the owner's next source is admitted by the kept enrollment and blocked with workspace_busy — no reply, no ordinary path, no feedback" : "; the owner's next source is ignored by the revoked enrollment, as in S4"}`,
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t, { openDelaySeconds: 6 });
    const id = messageIds();
    const pending = h.receive(id(1), "Remember WORD-s1b. Reply OK.");
    await h.setProjectStatus("p", "paused");
    assert.equal((await pending).code, "session_conflict");
    await h.setProjectStatus("p", "active");
    // Reload at once: the delayed open is still running.
    const log = await h.closeWithLog();
    assert.match(log, /后台关闭未全部完成/);
    await h.reactivate();
    // Wait for the orphaned open of the previous activation to settle.
    await settleDelayedOpen(h.dir);
    const ledger = await h.ledger();
    console.log("S1b ledger after the reload:", JSON.stringify(ledger));
    assert.deepEqual(ledger.launches, [{ state: "orphaned", code: "close_unconfirmed" }], JSON.stringify(ledger));
    assert.deepEqual(ledger.processes, [], JSON.stringify(ledger));
    assert.equal(ledger.reservations.length, 1, JSON.stringify(ledger));
    // The redelivered source stays a duplicate.
    assert.equal((await h.receive(id(1), "Remember WORD-s1b. Reply OK.", { eventId: "evt_again" })).status, "duplicate");
    const later = await h.receive(id(2), "new source after the reload");
    if (RETAIN) {
      // 6427ce5: admitted by the kept enrollment, then blocked by the
      // orphaned reservation (the S2 shape).
      blocked(later);
      assert.equal(later.code, "workspace_busy", JSON.stringify(later));
    } else {
      assert.deepEqual(later, { status: "ignored" });
    }
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.outbound.length, 0);
  },
);

test(
  `REVIEW-FACT S4: after an ordinary pause, re-enabling and reloading ${RETAIN ? "(6427ce5) serves the owner's new sources through the enrollment the pause kept — never revoked, no lifecycle row — and again after another reload" : "routes the owner's new sources to the revoked enrollment: claimed and ignored on every activation"}`,
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t);
    const id = messageIds();
    const first = await h.receive(id(1), "Remember WORD-s4. Reply OK.");
    assert.equal(first.delivery, "sent");
    const served = await h.ledger();
    assert.deepEqual(served.launches, [{ state: "active", code: null }]);
    // The documented exit: the audience is removed, the session stops.
    await h.setProjectStatus("p", "paused");
    await waitUntil(async () => (await h.ledger()).launches[0]?.state === "stopped", "launch stopped");
    const paused = await h.ledger();
    console.log("S4 ledger after the pause:", JSON.stringify(paused));
    assert.equal(paused.reservations.length, 0);
    // The documented re-enable: activation-time change, so a reload.
    await h.setProjectStatus("p", "active");
    await h.reopen();
    assert.equal(h.instance.store.snapshot().projects.find((p) => p.id === "p").status, "active");
    const later = await h.receive(id(2), "Remember WORD-s4b. Reply OK.");
    const ledger = await h.ledger();
    console.log("S4 ledger after re-enable and reload:", JSON.stringify(ledger));
    assert.deepEqual(ledger.claims.map((r) => r.messageId), [id(1), id(2)]);
    assert.deepEqual(
      ledger.lifecycle.map((r) => [r.state, r.reason]),
      RETAIN ? [] : [["revoked", "revoked"]],
    );
    // 6427ce5: the launch that served the new source holds the workspace;
    // before, nothing ran and the workspace stayed free.
    assert.equal(ledger.reservations.length, RETAIN ? 1 : 0);
    assert.equal(h.instance.store.snapshot().worker.status, "ready");
    await h.reopen();
    const again = await h.receive(id(3), "Remember WORD-s4c. Reply OK.");
    assert.deepEqual((await h.ledger()).claims.map((r) => r.messageId), [id(1), id(2), id(3)]);
    assert.equal(h.privateInputs.length, 0);
    if (RETAIN) {
      assert.equal(later.delivery, "sent", JSON.stringify(later));
      assert.equal(again.delivery, "sent", JSON.stringify(again));
      assert.equal(h.outbound.length, 3);
      return;
    }
    assert.deepEqual(later, { status: "ignored" });
    assert.deepEqual(again, { status: "ignored" });
    assert.equal(h.outbound.length, 1);
  },
);

test(
  "REVIEW S4 desired: after re-enabling, the owner's new sources are served by the route or handed to the ordinary path",
  { timeout: 180000, skip: needsClaude, todo: RETAIN ? undefined : "855a67a: retire() revokes the only enrollment of the project conversation; #enroll refuses it forever (authorization_revoked) while the durable claim keeps the source off the ordinary path" },
  async (t) => {
    const h = await harness(t);
    const id = messageIds();
    assert.equal((await h.receive(id(1), "Remember WORD-s4. Reply OK.")).delivery, "sent");
    await h.setProjectStatus("p", "paused");
    await waitUntil(async () => (await h.ledger()).launches[0]?.state === "stopped", "launch stopped");
    await h.setProjectStatus("p", "active");
    await h.reopen();
    const later = await h.receive(id(2), "Remember WORD-s4b. Reply OK.");
    assert.ok(later.delivery === "sent" || h.privateInputs.length === 1, JSON.stringify(later));
  },
);

test(
  "REVIEW S1 desired: a stop during the open settles the handle, confirms exit, releases the workspace and later sources are served",
  { timeout: 180000, skip: needsClaude, todo: "855a67a: cleanup() with pendingOpen returns orphaned and never releases the reservation; later sources get workspace_busy with no owner feedback" },
  async (t) => {
    const h = await harness(t, { openDelaySeconds: 6 });
    const id = messageIds();
    const pending = h.receive(id(1), "Remember WORD-s1. Reply OK.");
    await h.setProjectStatus("p", "paused");
    await pending;
    await settleDelayedOpen(h.dir);
    await h.setProjectStatus("p", "active");
    await h.reopen();
    const later = await h.receive(id(2), "Remember WORD-s1b. Reply OK.");
    assert.equal(later.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-s1b"]);
    assert.equal((await h.ledger()).reservations.length, 0);
  },
);

// Worker 1 dies by SIGKILL with one turn in flight at the model; the orphaned
// CLI writer is then stopped and its exit confirmed by the test. Returns the
// CLI pid and the ledger rows observed before the crash.
async function crashWithTurnInFlight(dir, model) {
  await seed(dir);
  const child = spawn(
    process.execPath,
    [crashWorker.pathname, dir, model.endpoint],
    { env: { ...process.env, CINGCING_CLAUDE_TEST_EXECUTABLE: claudeExecutable }, stdio: ["ignore", "pipe", "inherit"] },
  );
  let openPid;
  await new Promise((resolve, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        openPid = JSON.parse(buffer.slice(0, index)).openPid;
        resolve();
      }
    });
    child.once("exit", (code) => reject(new Error("worker exited early: " + code)));
    child.once("error", reject);
  });
  assert.ok(openPid, "CLI pid was observed");
  // The question is on the wire at the model before the worker dies, so the
  // submission is genuinely unknown: sent, never answered, never settled.
  await waitUntil(() => model.requests.length === 1, "model request");
  const before = await (async () => {
    const db = new DatabaseSync(join(dir, "managed-claude.sqlite"), { readOnly: true });
    try {
      return {
        turns: db.prepare("SELECT status FROM managed_turns").all().map((r) => r.status),
        launches: db.prepare("SELECT state FROM managed_launches").all().map((r) => r.state),
        processes: db.prepare("SELECT pid, exit_receipt AS exitReceipt FROM managed_processes").all().map((r) => ({ ...r })),
      };
    } finally {
      db.close();
    }
  })();
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.ok(exited(child.pid), "plugin worker is gone");
  assert.equal(existsSync(join(dir, "worker.lock")), true, "stale lock left behind");
  // The orphaned CLI writer outlives the worker. Recovery must not assume its
  // exit: confirm it is alive, then stop it and confirm it is gone.
  assert.equal(exited(openPid), false);
  process.kill(openPid, "SIGKILL");
  await waitUntil(() => exited(openPid), "CLI writer exit");
  return { openPid, before };
}

test(
  "REVIEW-FACT S2: a crashed worker leaves an active launch and a submitting turn; with both writers confirmed gone the route still only blocks new sources",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-claude-crash-"));
    const model = await gatedModel(reply);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await model.close();
      await rm(dir, { recursive: true, force: true });
    };
    // Only used when the crash step fails before the harness owns the release.
    let h;
    t.after(async () => {
      if (!h) await release();
    });
    const { openPid, before } = await crashWithTurnInFlight(dir, model);
    assert.deepEqual(before.turns, ["submitting"]);
    assert.deepEqual(before.launches, ["active"]);
    assert.deepEqual(before.processes.map((r) => [r.pid, r.exitReceipt]), [[openPid, null]]);
    // Worker 2: same state directory, same ledger, stale lock naming a dead pid.
    h = await harness(t, { dir, model, cleanup: release });
    assert.equal(existsSync(join(dir, "worker.lock")), true);
    const id = messageIds();
    // The route is active again and the claim is durable: the redelivered
    // source is a duplicate, never a new turn and never the ordinary path.
    assert.equal((await h.receive("om_crash1", "Remember WORD-crash. Reply OK.", { eventId: "evt_redelivered" })).status, "duplicate");
    const later = await h.receive(id(1), "new source after the crash");
    blocked(later);
    assert.equal(later.code, "workspace_busy");
    const ledger = await h.ledger();
    console.log("S2 ledger after the crash and a clean restart:", JSON.stringify(ledger));
    // The old source claim and the unknown submission are preserved verbatim;
    // nothing was replayed, completed or sent.
    assert.deepEqual(ledger.claims.map((r) => r.messageId), ["om_crash1", id(1)]);
    assert.deepEqual(ledger.turns.map((r) => r.status), ["submitting"]);
    assert.deepEqual(ledger.launches.map((r) => [r.state, r.code]), [["active", null]]);
    assert.equal(ledger.reservations.length, 1);
    // The writer was confirmed exited by the test, yet its row still has no
    // exit receipt: the restart recorded nothing about the dead process.
    assert.deepEqual(ledger.processes.map((r) => [r.pid, r.exitReceipt]), [[openPid, null]]);
    assert.equal(h.outbound.length, 0);
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.instance.store.snapshot().worker.status, "ready");
    // The only symptom is a stderr line at the next shutdown; the running
    // worker never leaves "ready" and the owner is never told.
    assert.match(await h.closeWithLog(), /后台关闭未全部完成/);
  },
);

test(
  "REVIEW S2 desired: once the writer is confirmed exited, a reconciliation releases the reservation, keeps old claims and unknown turns, and serves new sources",
  { timeout: 180000, skip: needsClaude, todo: "855a67a: no startup or next-admission reconciliation for managed-claude.sqlite; the reservation blocks every later source (workspace_busy) until manual ledger surgery" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-claude-crash-"));
    const model = await gatedModel(reply);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await model.close();
      await rm(dir, { recursive: true, force: true });
    };
    let h;
    t.after(async () => {
      if (!h) await release();
    });
    const { openPid } = await crashWithTurnInFlight(dir, model);
    h = await harness(t, { dir, model, cleanup: release });
    const id = messageIds();
    assert.equal((await h.receive("om_crash1", "Remember WORD-crash. Reply OK.", { eventId: "evt_redelivered" })).status, "duplicate");
    const later = await h.receive(id(1), "Remember WORD-after. Reply OK.");
    assert.equal(later.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-after"]);
    const ledger = await h.ledger();
    // Old generation stays denied and unsettled; the new one has its receipt.
    assert.deepEqual(ledger.claims.map((r) => r.messageId), ["om_crash1", id(1)]);
    assert.ok(["submitting", "uncertain", "interrupted"].includes(ledger.turns[0].status), JSON.stringify(ledger.turns));
    assert.equal(ledger.turns[1].status, "completed");
    assert.equal(ledger.reservations.length, 0);
    assert.ok(ledger.processes.find((r) => r.pid === openPid)?.exitReceipt, "the dead writer has an exit receipt");
    assert.doesNotMatch(await h.closeWithLog(), /后台关闭未全部完成/);
  },
);

test(
  "REVIEW-FACT S3: the selection file's mode and owner are not checked; a world-writable selection composes the route",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t, { file: true, selectionMode: 0o666 });
    assert.equal((await stat(join(h.dir, "claude-routing.json"))).mode & 0o777, 0o666);
    const id = messageIds();
    const first = await h.receive(id(1), "Remember WORD-s3. Reply OK.");
    // (No observer in file mode: 501db7c answers { status } only here.)
    assert.equal(first.status, "received");
    assert.deepEqual(h.outboundText(), ["stored WORD-s3"]);
    // The ledgers themselves are 0600.
    assert.equal((await stat(h.ledgerPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(h.dir, "state.json"))).mode & 0o777, 0o600);
  },
);

test(
  "REVIEW S3 desired: a selection file with group/other bits or a foreign owner is refused before composing the route",
  { timeout: 180000, skip: needsClaude, todo: "main.mjs readClaudeRoutingSelection only checks JSON shape; the state directory's 0700 mode is the sole protection" },
  async (t) => {
    const h = await harness(t, { file: true, selectionMode: 0o666 });
    const id = messageIds();
    const first = await h.receive(id(1), "Remember WORD-s3. Reply OK.");
    assert.equal(first.status, "ignored");
    assert.equal(existsSync(h.ledgerPath), false);
  },
);

test(
  `REVIEW-FACT (${CERT ? "d2ecae2" : "3a4777a..6f68d71"}): one wrong binding ${CERT ? "no longer fails the plugin activation — the route is dropped for the whole selection, both applications connect, the named projects' private chats take their ordinary paths and no ledger is created" : "fails the plugin activation with its own refusal — nothing connects, no ledger is created and the worker lock is released, so every project loses the route until the file is fixed"}; malformed JSON still refuses; a clean activation composes nothing on its own`,
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-claude-review-bad-"));
    const model = await gatedModel(reply);
    let instance;
    t.after(async () => {
      try {
        await instance?.close();
      } finally {
        await model.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
    await seed(dir);
    const host = {
      host: {
        has: () => true,
        call: async (name, input) =>
          name === "secrets.get" && ["app:p", "app:q"].includes(input.key) ? { value: "fixture-local-only" } : {},
      },
      panels: { handle: () => ({ dispose() {} }), post() {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
    };
    // Every activation attempt uses the same real Feishu connection path, so
    // the connection count shows whether any application was served at all.
    const handlers = new Map(),
      outbound = [],
      privateInputs = [],
      observed = new Map();
    let connections = 0;
    const base = {
      stateDirectory: dir,
      orca: {
        send: async (p, body) => {
          privateInputs.push({ terminal: p.terminalHandle, text: body });
          return { status: "input_accepted" };
        },
      },
      connectionFactory: (config) => {
        connections++;
        return new FeishuConnection({
          ...config,
          sdk: sdkStandIn(outbound, handlers),
          onMessage: (event, context) => observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
        });
      },
    };
    const receive = async (messageId, body, { app, actor, chat }) => {
      observed.delete(app);
      handlers.get(app)["im.message.receive_v1"](
        {
          event_id: "evt_" + messageId,
          app_id: app,
          sender: { sender_type: "user", sender_id: { open_id: actor } },
          message: {
            message_id: messageId,
            chat_id: chat,
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: body }),
          },
        },
        {},
      );
      await Promise.resolve();
      return observed.get(app);
    };
    const attempts = [
      ["wrong owner", { projects: [{ ...binding, ownerId: "ou_imposter" }], profile: profile(claudeExecutable, model.endpoint) }, /Claude private-chat binding does not match the project/],
      ["second binding mismatched", { projects: [{ ...binding }, { projectId: "q", ownerId: "ou_other", appId: "cli_fixture" }], profile: profile(claudeExecutable, model.endpoint) }, /Claude private-chat binding does not match the project/],
      ["duplicate project", { projects: [{ ...binding }, { ...binding }], profile: profile(claudeExecutable, model.endpoint) }, /Invalid Claude private-chat binding/],
      ["profile shape", { projects: [{ ...binding }], profile: { ...profile(claudeExecutable, model.endpoint), extra: 1 } }, /A Claude provider profile is required/],
    ];
    // 855a67a/3a4777a (and the Claude lineage through 6f68d71): every one of
    // these fails the activation with the binding's own refusal before any
    // connection or ledger. d2ecae2 wraps the ordinary entry's composition in
    // a try/catch: the activation succeeds, the route is dropped for the whole
    // selection and the bound project's private chat is back on its ordinary
    // path — silently for the owner (one console line).
    for (const [what, selection, refusal] of attempts) {
      const before = connections;
      if (!CERT) {
        instance = null;
        await assert.rejects(activatePlugin(host, { ...base, claudeRouting: selection }), refusal);
        assert.equal(connections, before, "nothing connected after " + what);
        assert.equal(existsSync(join(dir, "managed-claude.sqlite")), false, "no ledger after " + what);
        assert.equal(existsSync(join(dir, "worker.lock")), false, "lock released after " + what);
        continue;
      }
      instance = await activatePlugin(host, { ...base, claudeRouting: selection });
      await instance.recovery;
      assert.equal(connections, before + 2, "both applications connected after " + what);
      assert.equal(instance.store.snapshot().worker.status, "ready", "the worker after " + what);
      assert.equal(existsSync(join(dir, "managed-claude.sqlite")), false, "no ledger after " + what);
      privateInputs.length = 0;
      const id = messageIds();
      await receive(id(1), "p private after " + what, { app: "cli_fixture", actor: "ou_owner", chat: "oc_dm" });
      await receive(id(2), "q private after " + what, { app: "cli_other", actor: "ou_other", chat: "oc_other" });
      assert.deepEqual(privateInputs.map((i) => i.terminal), ["dm-terminal", "other-terminal"], "ordinary paths after " + what);
      assert.equal(outbound.length, 0, "no reply after " + what);
      await instance.close();
      instance = null;
      assert.equal(existsSync(join(dir, "worker.lock")), false, "lock released after " + what);
    }
    await writeFile(join(dir, "claude-routing.json"), "{not json", { mode: 0o600 });
    await assert.rejects(activatePlugin(host, base), /Claude 路由配置不是合法 JSON/);
    assert.equal(existsSync(join(dir, "worker.lock")), false);
    assert.equal(existsSync(join(dir, "managed-claude.sqlite")), false, "rejected selections never open the ledger");
    // Removing the selection restores activation; both projects are back on
    // their ordinary paths.
    await rm(join(dir, "claude-routing.json"));
    instance = await activatePlugin(host, base);
    await instance.recovery;
    assert.equal(instance.store.snapshot().worker.status, "ready");
    assert.deepEqual(instance.store.snapshot().projects.map((p) => p.status), ["active", "active"]);
    privateInputs.length = 0;
    const id = messageIds();
    await receive(id(1), "ordinary request on q", { app: "cli_other", actor: "ou_other", chat: "oc_other" });
    await receive(id(2), "ordinary request on p", { app: "cli_fixture", actor: "ou_owner", chat: "oc_dm" });
    assert.deepEqual(privateInputs.map((i) => i.terminal), ["other-terminal", "dm-terminal"]);
    assert.equal(outbound.length, 0);
    assert.equal(existsSync(join(dir, "managed-claude.sqlite")), false);
  },
);

test(
  "REVIEW desired: a wrong binding only affects that project's private chat (ordinary path or an explicitly closed route); the plugin and the other projects keep serving",
  { timeout: 180000, skip: needsClaude, todo: "855a67a: startManagedClaudeRouting rejects the whole selection and composePlugin releases the worker, so every project loses service until the file is fixed" },
  async (t) => {
    // q's binding names the wrong owner; p's is correct. p is served by the
    // route; q's private chat is either handed to the ordinary path or its
    // route is closed for the activation (ignored, with a suspended status the
    // host can read); q's other chats and the worker keep serving.
    const h = await harness(t, {
      projects: [{ ...binding }, { projectId: "q", ownerId: "ou_imposter", appId: "cli_other" }],
    });
    const id = messageIds();
    assert.equal((await h.receive(id(1), "Remember WORD-ok. Reply OK.")).delivery, "sent");
    const q = await h.receive(id(2), "ordinary request on q", { app: "cli_other", actor: "ou_other", chat: "oc_other" });
    assert.ok(h.privateInputs.length === 1 || q.status === "ignored", JSON.stringify(q));
    if (h.privateInputs.length === 1) assert.deepEqual(h.privateInputs.map((i) => i.terminal), ["other-terminal"]);
    assert.deepEqual((await h.ledger()).claims.map((r) => [r.project, r.messageId]), [["p", id(1)]]);
    assert.equal(h.instance.store.snapshot().worker.status, "ready");
  },
);

test(
  "REVIEW-FACT: non-owner, group and cross-project private chats are not claimed; owner text is bound to the owner's chat and application",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t);
    const id = messageIds();
    // A non-owner private chat on the bound application: ignored (the status
    // the ordinary path also returns), nothing sent or claimed.
    assert.equal((await h.receive(id(1), "who is this", { actor: "ou_stranger", chat: "oc_stranger" })).status, "ignored");
    // The owner of another project on that project's application: not bound,
    // so its ordinary path serves it and the Claude ledger never sees it.
    await h.receive(id(2), "ordinary request on q", { app: "cli_other", actor: "ou_other", chat: "oc_other" });
    assert.deepEqual(h.privateInputs.map((i) => i.terminal), ["other-terminal"]);
    assert.equal((await h.receive(id(3), "group text", { type: "group", chat: "oc_group" })).status, "ignored");
    assert.deepEqual((await h.ledger()).claims, []);
    assert.equal(h.outbound.length, 0);
    // Owner text: one turn, one send, bound to the owner's chat and app.
    const first = await h.receive(id(4), "Remember WORD-x. Reply OK.");
    assert.equal(first.delivery, "sent");
    assert.deepEqual(
      h.outbound.map(({ appId, params, data }) => [appId, params.receive_id_type, data.receive_id, text({ data })]),
      [["cli_fixture", "chat_id", "oc_dm", "stored WORD-x"]],
    );
    assert.deepEqual((await h.ledger()).claims.map((r) => [r.project, r.messageId]), [["p", id(4)]]);
    assert.equal(h.privateInputs.length, 1);
  },
);

test(
  "REVIEW-FACT: a committed send whose receipt is lost is recorded uncertain and a redelivery never sends again",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t, { loseSendReceipt: true });
    const id = messageIds();
    const first = await h.receive(id(1), "Remember WORD-u. Reply OK.");
    assert.equal(first.status, "received");
    assert.equal(first.delivery, "uncertain");
    assert.equal((await h.receive(id(1), "Remember WORD-u. Reply OK.", { eventId: "evt_again" })).status, "duplicate");
    const ledger = await h.ledger();
    assert.deepEqual(ledger.turns.map((r) => r.status), ["completed"]);
    assert.deepEqual(ledger.receipts.map((r) => [r.state, r.externalId]), [["uncertain", null]]);
    assert.equal(h.privateInputs.length, 0);
    // A later new source is served by the same session.
    const second = await h.receive(id(2), "Return the remembered word.");
    assert.equal(second.delivery, "uncertain");
    assert.equal((await h.ledger()).sessions.length, 1);
  },
);

test(
  "REVIEW-FACT S5: an SDK reconnect during a turn keeps the claim and the reply; a redelivery on the reconnected socket is a duplicate and the next turn is served",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const model = await gatedModel(async (body) => {
      await gate;
      return reply(body);
    });
    const h = await harness(t, { model, cleanup: () => model.close() });
    const id = messageIds();
    const pending = h.receive(id(1), "Remember WORD-s5. Reply OK.");
    await waitUntil(() => model.requests.length === 1, "first turn at the model");
    // The long connection drops and the SDK reconnects while the model holds
    // the first turn: same connection object and generation.
    await h.reconnect();
    const transport = h.instance.store.snapshot().projects.find((p) => p.id === "p").componentHealth.transport;
    console.log("S5 transport after the reconnect:", JSON.stringify(transport));
    assert.equal(transport.state, "connected");
    assert.equal(h.events.filter((e) => e.kind === "frame").length, 1);
    assert.equal(h.outbound.length, 0);
    // Feishu redelivers on the reconnected socket: a duplicate, never a second turn.
    assert.equal((await h.receive(id(1), "Remember WORD-s5. Reply OK.", { eventId: "evt_redelivered" })).status, "duplicate");
    release();
    assert.equal((await pending).delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-s5"]);
    assert.equal(h.privateInputs.length, 0);
    const second = await h.receive(id(2), "Return the remembered word.");
    assert.equal(second.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-s5", "recalled WORD-s5"]);
    const ledger = await h.ledger();
    console.log("S5 ledger:", JSON.stringify(ledger));
    assert.deepEqual(ledger.claims.map((r) => r.messageId), [id(1), id(2)]);
    assert.deepEqual(ledger.turns.map((r) => [r.seq, r.status]), [[1, "completed"], [2, "completed"]]);
    assert.deepEqual(ledger.sessions.map((r) => r.state), ["active"]);
    assert.equal(h.events.filter((e) => e.kind === "open").length, 1);
  },
);

test(
  "REVIEW-FACT S6 (control): without any route activity a paused project's ordinary path ignores the owner's private source and serves it again once active",
  { timeout: 60000, skip: needsClaude },
  async (t) => {
    const h = await harness(t);
    await h.setProjectStatus("p", "paused");
    assert.equal((await h.receive("om_s6ctl_1", "paused, no route activity")).status, "ignored");
    assert.equal(h.privateInputs.length, 0);
    await h.setProjectStatus("p", "active");
    assert.equal((await h.receive("om_s6ctl_2", "active, no route activity")).status, "received");
    assert.equal(h.privateInputs.length, 1);
    assert.equal((await h.ledger()).claims.length, 0);
  },
);

test(
  `REVIEW-FACT S6: pausing with a turn in flight records the turn uncertain and the queued source blocked, stops the launch with a confirmed exit receipt and releases the workspace${RETAIN ? " (6427ce5: the enrollment stays, no lifecycle row)" : " and revokes the enrollment"}; new sources are not claimed, and after re-enabling without a reload the ordinary path serves them`,
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const model = await gatedModel(async (body) => {
      await gate;
      return reply(body);
    });
    const h = await harness(t, { model, cleanup: () => model.close() });
    const id = messageIds();
    const first = h.receive(id(1), "Remember WORD-s6. Reply OK.");
    await waitUntil(() => model.requests.length === 1, "first turn at the model");
    const second = h.receive(id(2), "queued behind the first turn");
    await h.setProjectStatus("p", "paused");
    // Neither source gets a reply or feedback: the owner removed the audience.
    // 855a67a admits the queued source and records it blocked
    // (enrollment_disabled); 0db4312 (node 3) answers ignored before claiming
    // it, because turn() exits on the retired binding before its try/finally.
    const a = await first;
    assert.deepEqual(
      { status: a.status, delivery: a.delivery, state: a.state, code: a.code },
      { status: "received", delivery: "none", state: "uncertain", code: "provider_unavailable" },
    );
    const b = await second;
    if (b.status === "received") blocked(b);
    else assert.equal(b.status, "ignored");
    const queuedClaimed = b.status === "received";
    const claimed = queuedClaimed ? [id(1), id(2)] : [id(1)];
    assert.equal(h.outbound.length, 0);
    assert.equal(h.privateInputs.length, 0);
    // The stop settles on its own: the launch is stopped, the CLI exit has a
    // receipt, the workspace reservation and the session are released.
    await waitUntil(async () => {
      const l = await h.ledger();
      return (
        l.launches.every((r) => r.state === "stopped") &&
        l.processes.every((r) => r.exitReceipt && exited(r.pid)) &&
        l.reservations.length === 0
      );
    }, "the stop to settle", 10000);
    const ledger = await h.ledger();
    console.log("S6 ledger after the stop:", JSON.stringify(ledger));
    assert.deepEqual(ledger.turns.map((r) => [r.seq, r.status]), [[1, "uncertain"]]);
    assert.deepEqual(ledger.dispatches.map((r) => r.code), ["provider_unavailable", ...(queuedClaimed ? ["enrollment_disabled"] : [])]);
    assert.deepEqual(ledger.sessions.map((r) => r.state), ["released"]);
    assert.deepEqual(ledger.lifecycle.map((r) => r.state), RETAIN ? [] : ["revoked"]);
    assert.deepEqual(ledger.claims.map((r) => r.messageId), claimed);
    // While paused a new source is neither claimed nor served, as for any
    // paused project (see the control).
    assert.equal((await h.receive(id(3), "while paused")).status, "ignored");
    assert.equal(h.privateInputs.length, 0);
    assert.deepEqual((await h.ledger()).claims.map((r) => r.messageId), claimed);
    // Re-enabling without a reload does not bring the route back: the retired
    // binding answers ignored before its duplicate check (no second turn),
    // and the ordinary path serves the owner's new sources for the rest of
    // the activation. A redelivery of the queued source follows its claim:
    // ignored when 855a67a claimed it, served by the ordinary path when
    // 0db4312 dropped it unclaimed.
    await h.setProjectStatus("p", "active");
    assert.equal((await h.receive(id(1), "Remember WORD-s6. Reply OK.", { eventId: "evt_again" })).status, "ignored");
    assert.equal((await h.receive(id(2), "queued behind the first turn", { eventId: "evt_again2" })).status, queuedClaimed ? "ignored" : "received");
    assert.equal((await h.receive(id(4), "after re-enable")).status, "received");
    assert.equal(h.privateInputs.length, queuedClaimed ? 1 : 2);
    assert.equal(h.outbound.length, 0);
    assert.deepEqual((await h.ledger()).claims.map((r) => r.messageId), claimed);
    assert.deepEqual((await h.ledger()).turns.map((r) => [r.seq, r.status]), [[1, "uncertain"]]);
    release();
  },
);

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The sender generation changes when the runtime replaces a connection
// (production: recheckTransport -> connectNow after a heartbeat loss). The
// route's transport check is bound to the replaced connection.
test(
  "REVIEW-FACT S7: a connection replacement with a turn in flight strands the completed reply (ignored, outbox pending), drops the queued source and a new source arriving while the launch stops, and the next source starts a new session; a reload does not drain the stranded reply",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const model = await gatedModel(async (body) => {
      await gate;
      return reply(body);
    });
    const h = await harness(t, { model, cleanup: () => model.close() });
    const id = messageIds();
    const transport = () =>
      h.instance.store.snapshot().projects.find((p) => p.id === "p").componentHealth.transport;
    const first = h.receive(id(1), "Remember WORD-s7. Reply OK.");
    await waitUntil(() => model.requests.length === 1, "first turn at the model");
    const second = h.receive(id(2), "queued behind the first turn");
    // 855a67a admits the queued source right away; 0db4312 keeps it in the
    // binding's chain until the first turn's terminal state (no ledger row).
    await pause(300);
    await h.instance.runtime.connectNow("p");
    await waitUntil(() => transport().state === "connected" && transport().generation === 2, "the replacement connection", 10000);
    // The model answers right after the replacement.
    release();
    // The turn completes but its reply is stranded: the route answers
    // ignored, the outbox row and its delivery stay pending, nothing is sent.
    assert.deepEqual({ status: (await first).status }, { status: "ignored" });
    // The queued source is dropped without a reply: blocked on 855a67a
    // (claimed), ignored unclaimed on 0db4312 (node 3).
    const b = await second;
    const queuedClaimed = b.status === "received";
    if (queuedClaimed) {
      assert.equal(b.state, "blocked");
      assert.equal(b.code, "authorization_revoked");
    } else assert.equal(b.status, "ignored");
    assert.equal(h.outbound.length, 0);
    assert.equal(h.privateInputs.length, 0);
    const ledger = await h.ledger();
    console.log("S7 ledger after the replacement:", JSON.stringify(ledger));
    assert.deepEqual(ledger.turns.map((r) => [r.seq, r.status]), [[1, "completed"]]);
    assert.deepEqual(ledger.receipts.map((r) => r.state), ["pending"]);
    assert.deepEqual(ledger.outbox, ["pending"]);
    assert.deepEqual(ledger.claims.map((r) => r.messageId), queuedClaimed ? [id(1), id(2)] : [id(1)]);
    // Redeliveries are duplicates: by the durable claim on 855a67a, and for
    // the unclaimed queued source on 0db4312 by the stale in-memory job.
    assert.equal((await h.receive(id(1), "Remember WORD-s7. Reply OK.", { eventId: "evt_r1" })).status, "duplicate");
    assert.equal((await h.receive(id(2), "queued behind the first turn", { eventId: "evt_r2" })).status, "duplicate");
    // A new source on the new connection arrives while the launch stops.
    const c = await h.receive(id(3), "Return the remembered word.");
    assert.equal(c.state, "blocked");
    assert.equal(c.code, "session_conflict");
    assert.equal(h.outbound.length, 0);
    // The next one is served on a new session: the first turn's memory is gone.
    const d = await h.receive(id(4), "Return the remembered word.");
    assert.equal(d.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["recalled WORD-none"]);
    assert.equal(h.privateInputs.length, 0);
    const after = await h.ledger();
    assert.deepEqual(after.sessions.map((r) => r.state), ["released", "active"]);
    assert.deepEqual(after.claims.map((r) => r.messageId), [...(queuedClaimed ? [id(1), id(2)] : [id(1)]), id(3), id(4)]);
    // A reload settles the launch but never drains the stranded reply.
    await h.reopen();
    await pause(1000);
    assert.deepEqual(h.outboundText(), ["recalled WORD-none"]);
    const reopened = await h.ledger();
    assert.deepEqual(reopened.outbox, ["pending", "pending"]);
    assert.deepEqual(reopened.receipts.map((r) => r.state), ["pending", "sent"]);
    assert.deepEqual(reopened.launches.map((r) => r.state), ["stopped", "stopped"]);
  },
);

test(
  "REVIEW-FACT S7 (control): a connection replacement while the route is idle costs nothing: the next source is served on the same session",
  { timeout: 180000, skip: needsClaude },
  async (t) => {
    const h = await harness(t);
    const id = messageIds();
    assert.equal((await h.receive(id(1), "Remember WORD-s7c. Reply OK.")).delivery, "sent");
    const transport = () =>
      h.instance.store.snapshot().projects.find((p) => p.id === "p").componentHealth.transport;
    await h.instance.runtime.connectNow("p");
    await waitUntil(() => transport().state === "connected" && transport().generation === 2, "the replacement connection", 10000);
    const second = await h.receive(id(2), "Return the remembered word.");
    assert.equal(second.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-s7c", "recalled WORD-s7c"]);
    assert.equal((await h.ledger()).sessions.length, 1);
    assert.equal(h.privateInputs.length, 0);
  },
);

test(
  "REVIEW S7 desired: after a connection replacement the in-flight reply is delivered on the new connection (or recorded uncertain), the queued source is served or left unclaimed, the next source keeps the session, and no reply is stranded",
  { timeout: 180000, skip: needsClaude, todo: "855a67a/0db4312: the route's transport check is bound to the replaced connection, so the completed reply is stranded pending, the queued source and the next source are dropped and the following one starts a new session" },
  async (t) => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const model = await gatedModel(async (body) => {
      await gate;
      return reply(body);
    });
    const h = await harness(t, { model, cleanup: () => model.close() });
    const id = messageIds();
    const transport = () =>
      h.instance.store.snapshot().projects.find((p) => p.id === "p").componentHealth.transport;
    const first = h.receive(id(1), "Remember WORD-s7. Reply OK.");
    await waitUntil(() => model.requests.length === 1, "first turn at the model");
    const second = h.receive(id(2), "queued behind the first turn");
    await h.instance.runtime.connectNow("p");
    await waitUntil(() => transport().state === "connected" && transport().generation === 2, "the replacement connection", 10000);
    release();
    const a = await first;
    assert.ok(a.delivery === "sent" || a.delivery === "uncertain", JSON.stringify(a));
    const b = await second;
    assert.ok(b.delivery === "sent" || b.status === "ignored", JSON.stringify(b));
    assert.equal(h.privateInputs.length, 0);
    // An unclaimed dropped source is not refused as a duplicate.
    if (b.status === "ignored") {
      const claimed = (await h.ledger()).claims.map((r) => r.messageId);
      assert.equal(claimed.includes(id(2)), false);
    }
    const c = await h.receive(id(3), "Return the remembered word.");
    assert.equal(c.delivery, "sent");
    // Same session: the first turn's memory survives.
    assert.deepEqual(h.outboundText().slice(-1), ["recalled WORD-s7"]);
    const ledger = await h.ledger();
    assert.equal(ledger.sessions.length, 1);
    // No completed turn is left with an unsent reply.
    assert.deepEqual(ledger.receipts.map((r) => r.state), ledger.turns.map(() => "sent"));
  },
);

// Packaging facts: the staged production site names a Claude target only from
// an explicit, reviewed proposal. 855a67a: createAtomicPlugin admitted no
// Claude key. 501db7c: the entry forwarded site.managedClaudeRouting, but the
// staging produced none (the former "B1 desired"). Since the proposal
// derivation (59f8603/1d90e4c) the staging reads an optional
// --managed-claude-proposal ({version:1, projectId, profile}) like the group
// proposal, derives the anchor's single-target candidate read-only (the Core
// state on disk, the pilot ledger's settlement) with a refusal code for every
// way the switch step would refuse later, and seals it into the site with its
// handover candidate; without the flag the site carries no Claude key. The
// rollback entry's explicit switch (claudeSelectionFile: false, 730c8d8)
// composes no route from a residual selection file (E3b in the entry review).
test("REVIEW-FACT B1 (730c8d8; the 855a67a and 501db7c shapes kept): the staging derives the anchor's Claude proposal only from an explicit --managed-claude-proposal, read-only and with a code for every later refusal, and seals it into the site with its handover candidate; without the flag the site carries no Claude key and the release pair composes no route", async () => {
  const main = await readFile(new URL("../src/main.mjs", import.meta.url), "utf8");
  const entry = await readFile(new URL("../scripts/release/owner-pilot-entry.mjs", import.meta.url), "utf8");
  const fallback = await readFile(new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url), "utf8");
  const pair = await readFile(new URL("../scripts/release/bundle-owner-pair.mjs", import.meta.url), "utf8");
  const stage = await readFile(new URL("../scripts/stage-owner-pilot.mjs", import.meta.url), "utf8");
  const proposal = await readFile(new URL("../scripts/release/claude-handover-proposal.mjs", import.meta.url), "utf8");
  // 855a67a only: the selection block is guarded by `if (!atomic)` and
  // createAtomicPlugin admits no Claude key.
  if (!/managedClaudeRouting/.test(entry)) {
    assert.match(main, /if \(!atomic\) \{\s*const selection = options\.claudeRouting \?\? \(await readClaudeRoutingSelection\(directory\)\);/);
    assert.match(main, /\[...required, "projectBaseDirectory", "ownerPilotStartupInputs", "assertOwnerPilotSiteCurrent", "recoveredOwnerOperationId", "managedGroupRouting"\]/);
    assert.doesNotMatch(entry, /claude/i);
  } else if (!/--managed-claude-proposal/.test(stage)) {
    // 501db7c up to the revision before the staging learned the flag: the
    // entry forwards the key but the site spreads only the group proposal and
    // the pilot project; no flag, decision or ledger input produces a Claude
    // proposal.
    assert.match(stage, /\.\.\.\(managedGroupRouting \? \{ managedGroupRouting \} : \{\}\),\s*\.\.\.original,/);
    assert.doesNotMatch(stage, /managedClaudeRouting/);
  } else {
    // 730c8d8: the optional flag, like the group proposal's; the candidate is
    // derived from the stopped, sealed state.json and the ledger's
    // settlement, never assembled from the operator's file alone.
    assert.match(stage, /\["--managed-group-proposal", "--managed-claude-proposal"\]\.includes\(flags\[i\]\)/);
    assert.match(
      stage,
      /const managedClaude = proposals\["--managed-claude-proposal"\]\s*\? claudeHandoverProposal\(\{\s*file: proposals\["--managed-claude-proposal"\],\s*state,\s*projectId: original\.projectId,\s*settlement: pilotSettlement\(\{ ledgerFile: dbFile, state, projectId: original\.projectId \}\),\s*\}\)\s*: null;/,
    );
    assert.match(
      stage,
      /\.\.\.\(managedGroupRouting \? \{ managedGroupRouting \} : \{\}\),\s*\.\.\.\(managedClaude \? \{ managedClaudeRouting: managedClaude\.proposal, managedClaudeHandover: managedClaude\.handover \} : \{\}\),\s*\.\.\.original,/,
    );
    // Read-only: the proposal module writes nothing.
    assert.doesNotMatch(proposal, /\bwriteFileSync\b|\bappendFileSync\b|\bmkdirSync\b|\brmSync\b/);
    // One target, the anchor's; audience and digests come from Core, not the file.
    assert.match(
      proposal,
      /projects: \[\s*\{\s*projectId,\s*ownerId: anchor\.ownerId,\s*appId: anchor\.appId,\s*chatId: anchor\.chatId,\s*handoff: \{ version: 1, anchorDigest, activationsDigest \},\s*\},\s*\],/,
    );
    for (const code of [
      "CLAUDE_PROPOSAL_UNREADABLE",
      "CLAUDE_PROPOSAL_INVALID",
      "CLAUDE_PROPOSAL_PROJECT",
      "CLAUDE_HANDOVER_UNSETTLED",
      "CLAUDE_HANDOVER_BINDING",
      "CLAUDE_HANDOVER_SETTLEMENT_STALE",
      "CLAUDE_PROPOSAL_PROFILE",
      "CLAUDE_PROPOSAL_BINDING",
    ])
      assert.ok(proposal.includes('"' + code + '"'), code);
    // The production entry forwards the site's proposal; createAtomicPlugin
    // admits it and the atomic branch composes it.
    assert.match(entry, /\.\.\.\(site\.managedClaudeRouting \? \{ managedClaudeRouting: site\.managedClaudeRouting \} : \{\}\),/);
    assert.match(main, /"managedGroupRouting", "managedClaudeRouting"\]/);
    assert.match(main, /atomic\.managedClaudeRouting[\s\S]{0,600}startManagedClaudeRouting\(/);
    // The rollback entry's explicit switch: no selection file is read.
    assert.match(fallback, /await legacy\(host, \{ claudeSelectionFile: false \}\);/);
    assert.match(
      main,
      /const selection =\s*options\.claudeRouting \?\?\s*\(options\.claudeSelectionFile === false\s*\? null\s*: await readClaudeRoutingSelection\(directory\)\);/,
    );
  }
  // The candidate and fallback main.mjs are the entry bundles written over
  // the ordinary build output (which ships the sidecars); the pair bundler
  // names no route module itself.
  assert.match(stage, /cpSync\(site\.fallback, site\.candidate, \{ recursive: true \}\);\s*site\.candidateId = identity\(site\.candidate, true\);\s*await bundleOwnerPair\(root, site\);/);
  assert.match(pair, /\["owner-pilot-entry", site\.candidate\],\s*\["owner-pilot-fallback", site\.fallback\]/);
  assert.match(pair, /define: \{ __CINGCING_OWNER_SITE__: JSON\.stringify\(site\) \}/);
});
