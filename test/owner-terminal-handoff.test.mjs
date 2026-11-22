import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { NativeSessionAdapter } from "../src/native.mjs";
import { OrcaAdapter } from "../src/orca.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { createOwnerTerminalHandoff } from "../src/owner-terminal-handoff.mjs";

// Controlled children supply an actual IPC hello and independent exit/close.
// Only this supervisor can create/replace a fixture writer. It fences before spawn.
function spawnWriter(identity) {
  const nonce = crypto.randomUUID();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
   const [nonce,identity]=process.argv.slice(1);
   process.send({nonce,identity:JSON.parse(identity),pid:process.pid});
   process.on("message", msg=>msg.stop?process.exit(0):process.send({requestId:"original-request",stages:["turn_started"],key:msg.key}));
   process.on("disconnect",()=>process.exit(0));
 `,
      nonce,
      JSON.stringify(identity),
    ],
    { env: {}, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const ready = once(child, "message").then(([hello]) => {
    assert.deepEqual(hello, { nonce, identity, pid: child.pid });
  });
  let exited = false,
    closed = false;
  const physical = Promise.all([
    once(child, "exit").then(() => (exited = true)),
    once(child, "close").then(() => (closed = true)),
  ]);
  return {
    child,
    ready,
    identity,
    dead: () => exited && closed,
    async stop() {
      if (child.connected) child.send({ stop: true });
      await physical;
    },
  };
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "owner-pty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = createProject({
    id: "p",
    name: "test",
    ownerId: "user",
    appId: "app",
    workspacePath: dir,
    worktreeId: "r::" + dir,
    terminalHandle: "old",
    harness: "codex",
  });
  const anchor = {
    version: 1,
    providerId: "thread",
    providerKey: "session_id",
    harness: "codex",
    transcriptPath: join(dir, "thread.jsonl"),
    workspacePath: dir,
    worktreeId: p.worktreeId,
  };
  const s = new Store(join(dir, "state"));
  await s.load();
  p.nativeSessions = { owner: { terminalHandle: "old", anchor } };
  const target = {
    id: "owner",
    workspacePath: dir,
    worktreeId: p.worktreeId,
    harness: "codex",
    terminalHandle: "old",
  };
  const old = ["queued", "blocked", "uncertain"].map((status, i) => ({
    id: "old-" + i,
    projectId: "p",
    kind: "message",
    target,
    sessionAnchor: anchor,
    status,
    text: "old input",
    ...(i === 1 ? { errorCode: "terminal_binding_missing" } : {}),
  }));
  await s.transact((x) => {
    x.projects.push(p);
    x.deliveries.push(...old);
  });
  const tracker = createAuthorityTracker(s);
  t.after(() => tracker.close());
  const h = { tabs: [], posts: [], inc: "inc-new", writable: true };
  const tab = (id) => ({
    type: "terminal",
    terminal: id,
    parentTabId: "tab",
    leafId: "leaf",
    ptyId: "pty-" + id,
    incarnationId: h.inc,
    status: "ready",
    agentStatus: {
      terminalHandle: id,
      worktreeId: p.worktreeId,
      paneKey: "tab:leaf",
      agentType: "codex",
      providerSession: {
        id: h.thread ?? anchor.providerId,
        key: "session_id",
        cwd: dir,
        transcriptPath: anchor.transcriptPath,
      },
    },
  });
  const native = new NativeSessionAdapter({
    call: async (m, args) => {
      assert.equal(m, "session.tabs.list");
      await h.onLocate?.();
      return {
        ok: true,
        _meta: { runtimeId: "host" },
        result: {
          worktree: p.worktreeId,
          tabs: [
            ...h.tabs.map(tab),
            ...(h.chat ? [{ type: "agent-session", agent: "codex" }] : []),
          ],
        },
      };
    },
  });
  const orca = new OrcaAdapter({
    run: async (_exe, args) => {
      const op = args.slice(0, 2).join(" ");
      let result;
      if (op === "terminal list")
        result = {
          terminals: h.tabs.map((handle) => ({
            handle,
            worktreeId: h.foreignWorkspace ? "other" : p.worktreeId,
            worktreePath: dir,
            executionHostId: "local",
            incarnationId: h.otherInc ? "foreign" : h.inc,
            ptyId: "pty-" + handle,
            agentIdentity: "codex",
            connected: true,
            writable: h.writable,
            orphaned: false,
          })),
        };
      else if (op === "terminal read") {
        h.onRead?.();
        result = { terminal: { tail: [] } };
      } else if (op === "terminal send") {
        h.posts.push(args);
        const key = crypto.randomUUID(),
          ack = once(successor.child, "message");
        assert.equal(
          args[args.indexOf("--terminal") + 1],
          successor.identity.terminalHandle,
        );
        successor.child.send({ key, text: args[args.indexOf("--text") + 1] });
        const [receipt] = await ack;
        assert.equal(receipt.key, key);
        result = h.noReceipt
          ? { send: { accepted: true } }
          : { send: { accepted: true, prompt: receipt } };
      } else throw Error("unexpected CLI operation");
      return { stdout: JSON.stringify({ ok: true, result }) };
    },
  });
  const runtime = new Runtime({ store: s, native, orca, clock: Date.now });
  runtime.native = native;
  // Fixture supervisor is the only creator; binds the real child's event source
  // before use and records any replacement before starting that writer.
  const identity = {
    projectId: p.id,
    worktreeId: p.worktreeId,
    providerId: anchor.providerId,
    chatId: "old-chat",
    chatFence: 4,
    chatPane: "old-pane",
    hostRuntime: "host",
    oldIncarnation: "inc-old",
  };
  const read = async (method) => {
    const data = {
      "terminal.show": {
        terminal: {
          handle: "old",
          worktreeId: p.worktreeId,
          worktreePath: dir,
          executionHostId: "local",
          orphaned: true,
          connected: false,
          writable: false,
          incarnationId: "inc-old",
          tabId: "old-tab",
          leafId: "old-leaf",
        },
      },
      "session.tabs.list": {
        worktree: p.worktreeId,
        retiredTerminalSurfaces: [
          {
            terminal: "old",
            incarnationId: "inc-old",
            parentTabId: "old-tab",
            leafId: "old-leaf",
          },
        ],
        tabs: [
          { type: "agent-session", sessionId: "old-chat", agent: "codex" },
        ],
      },
      "agent.show": {
        kind: "chat",
        orcaSessionId: "old-chat",
        places: [
          {
            kind: "chat",
            orcaSessionId: "old-chat",
            agent: "codex",
            worktreeId: p.worktreeId,
            hostId: "local",
            paneKey: "old-pane",
          },
        ],
      },
      "agentSession.history": {
        ok: true,
        providerSession: { key: "session_id", id: anchor.providerId },
        page: { sessionId: "old-chat", fence: 4, submissions: [] },
      },
    };
    return { ok: true, _meta: { runtimeId: "host" }, result: data[method] };
  };
  let generation = 1,
    successor,
    replacement;
  const oldWriter = spawnWriter(identity);
  await oldWriter.ready;
  const nextId = {
    projectId: p.id,
    worktreeId: p.worktreeId,
    providerId: anchor.providerId,
    terminalHandle: "new",
    incarnationId: "inc-new",
    ptyId: "pty-new",
    paneKey: "tab:leaf",
    runtimeId: "host",
  };
  t.after(async () => {
    await Promise.all(
      [oldWriter, successor, replacement].filter(Boolean).map((w) => w.stop()),
    );
  });
  const acquire = (binding, target) => {
    const verify = () => {
      assert.deepEqual(binding, oldWriter.identity);
      assert.ok(oldWriter.dead());
      assert.equal(generation, 1);
      assert.ok(successor?.child.connected && !successor.dead());
      assert.deepEqual(
        { ...binding, providerId: target.sessionAnchor.providerId },
        identity,
      );
      for (const k of [
        "terminalHandle",
        "incarnationId",
        "ptyId",
        "paneKey",
        "runtimeId",
      ])
        assert.equal(target[k], successor.identity[k]);
    };
    verify();
    return verify;
  };
  const release = async () => {
    await oldWriter.stop();
    successor = spawnWriter(nextId);
    await successor.ready;
  };
  const restart = () => {
    generation++;
    replacement = spawnWriter(identity);
    return replacement.ready;
  };
  const service = createOwnerTerminalHandoff({
    runtime,
    tracker,
    projectId: "p",
    chatId: "old-chat",
    acquire,
    read,
  });
  const incoming = (id) =>
    runtime.incoming("p", {
      eventId: "event-" + id,
      messageId: id,
      source: "feishu",
      actorId: "user",
      senderType: "user",
      chatId: "dm",
      chatType: "p2p",
      messageType: "text",
      mentions: [],
      mentionedBot: false,
      text: id,
      parts: [{ type: "text", text: id }],
    });
  return {
    s,
    p,
    old,
    h,
    runtime,
    tracker,
    service,
    incoming,
    acquire,
    read,
    release,
    restart,
  };
}
test("prepare, actual old child close, unique same-thread successor and only post-cutover new input", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.incoming("during");
  f.h.tabs = ["new"];
  await assert.rejects(f.service.activate("new"));
  assert.deepEqual(f.h.posts, []);
  await f.release();
  await f.service.activate("new");
  await f.runtime.flush();
  assert.equal(f.h.posts.length, 0);
  await f.incoming("after");
  await f.incoming("after");
  assert.equal(f.h.posts.length, 1);
  const ds = f.s.snapshot().deliveries;
  assert.deepEqual(ds.slice(0, 3), f.old);
  const row = ds.find((d) => d.source?.messageId === "after");
  assert.equal(row.target.terminalHandle, "new");
  assert.equal(row.status, "turn_started");
  assert.equal(row.requestId, "original-request");
});
test("reopen prepared Store keeps old rows and newly received rows reconcilable; no auto relocation", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.incoming("during");
  const before = f.s.snapshot();
  const reopened = new Store(f.s.file);
  await reopened.load();
  const rt = new Runtime({
    store: reopened,
    orca: f.runtime.orca,
    native: f.runtime.native,
  });
  await rt.recover();
  await rt.flush();
  f.h.tabs = ["new"];
  assert.equal(await rt.recoverNativeBinding(rt.project("p")), false);
  assert.equal(f.h.posts.length, 0);
  assert.deepEqual(reopened.snapshot().deliveries, before.deliveries);
  await assert.rejects(
    reopened.transact((s) => {
      delete s.projects[0].ownerTerminalHandoff;
    }),
  );
  await assert.rejects(
    reopened.transact((s) => {
      s.deliveries[0].text = "rewrite";
    }),
  );
});
for (const mode of [
  "two",
  "foreign",
  "closed",
  "chat",
  "different-workspace",
  "wrong-incarnation",
])
  test("reject candidate " + mode, async (t) => {
    const f = await fixture(t);
    await f.service.prepare();
    await f.release();
    f.h.tabs = mode === "two" ? ["new", "second"] : ["new"];
    if (mode === "foreign") f.h.thread = "forked-thread";
    if (mode === "closed") f.h.writable = false;
    if (mode === "chat") f.h.chat = true;
    if (mode === "different-workspace") f.h.foreignWorkspace = true;
    if (mode === "wrong-incarnation") f.h.otherInc = true;
    await assert.rejects(f.service.activate("new"));
    assert.deepEqual(f.s.snapshot().deliveries, f.old);
    assert.equal(f.runtime.project("p").terminalHandle, "old");
  });
test("replacement writer during terminal screen read prevents the actual CLI submission", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  await f.service.activate("new");
  f.h.onRead = f.restart;
  await f.incoming("after");
  assert.equal(f.h.posts.length, 0);
  const row = f.s.snapshot().deliveries.at(-1);
  assert.equal(row.errorCode, "owner_handoff_revoked");
});
test("restart after activation denies post even when new handle looks identical; keeps receipt/accounting", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  await f.service.activate("new");
  await f.incoming("after");
  const db = new Store(f.s.file);
  await db.load();
  const rt = new Runtime({
    store: db,
    native: f.runtime.native,
    orca: f.runtime.orca,
  });
  await rt.recover();
  await rt.flush();
  assert.equal(f.h.posts.length, 1);
  assert.deepEqual(db.snapshot().deliveries.slice(0, 3), f.old);
  assert.equal(db.snapshot().deliveries.at(-1).requestId, "original-request");
});
test("request with only accepted wrapper and no original prompt receipt stays uncertain", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  await f.service.activate("new");
  f.h.noReceipt = true;
  await f.incoming("lost");
  await f.runtime.flush();
  assert.equal(f.h.posts.length, 1);
  assert.equal(f.s.snapshot().deliveries.at(-1).status, "uncertain");
});
test("explicit requalification after reopening affects only fresh inputs; records during both gaps stay put", async (t) => {
  const f = await fixture(t);
  const { id } = await f.service.prepare();
  await f.incoming("prepare-gap");
  const db = new Store(f.s.file);
  await db.load();
  const rt = new Runtime({
    store: db,
    orca: f.runtime.orca,
    native: f.runtime.native,
  });
  const tr = createAuthorityTracker(db);
  t.after(() => tr.close());
  const service = createOwnerTerminalHandoff({
    runtime: rt,
    tracker: tr,
    projectId: "p",
    chatId: "old-chat",
    acquire: f.acquire,
    read: f.read,
  });
  service.resumePrepared(id);
  await f.release();
  f.h.tabs = ["new"];
  await service.activate("new");
  const again = new Store(db.file);
  await again.load();
  const r2 = new Runtime({
      store: again,
      orca: f.runtime.orca,
      native: f.runtime.native,
    }),
    t2 = createAuthorityTracker(again);
  t.after(() => t2.close());
  const late = createOwnerTerminalHandoff({
    runtime: r2,
    tracker: t2,
    projectId: "p",
    chatId: "old-chat",
    acquire: f.acquire,
    read: f.read,
  });
  const receive = (msg) =>
    r2.incoming("p", {
      eventId: "ev-" + msg,
      messageId: msg,
      source: "feishu",
      actorId: "user",
      senderType: "user",
      chatId: "dm",
      chatType: "p2p",
      messageType: "text",
      mentions: [],
      mentionedBot: false,
      text: msg,
      parts: [{ type: "text", text: msg }],
    });
  await receive("restart-gap");
  assert.equal(f.h.posts.length, 0);
  await late.requalifyActive(id);
  await r2.flush();
  assert.equal(f.h.posts.length, 0);
  await receive("fresh");
  assert.equal(f.h.posts.length, 1);
  const rows = again.snapshot().deliveries;
  assert.deepEqual(rows.slice(0, 3), f.old);
  assert.deepEqual(
    rows.slice(3).map((x) => x.status),
    ["queued", "queued", "turn_started"],
  );
  assert.equal(late.inspect().records.at(-1).requestId, "original-request");
});

test("loss of activation response after durable commit leaves no usable writer and old rows immutable", async (t) => {
  const f = await fixture(t);
  const { id } = await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  f.runtime.onChange = () => {
    throw Error("lost after commit");
  };
  await assert.rejects(f.service.activate("new"));
  f.runtime.onChange = () => {};
  assert.equal(f.service.inspect().phase, "active");
  await f.incoming("after failure");
  assert.equal(f.h.posts.length, 0);
  assert.deepEqual(f.s.snapshot().deliveries.slice(0, 3), f.old);
  assert.equal(f.service.inspect().records.at(-1).admission, "during");
  const next = createOwnerTerminalHandoff({
    runtime: f.runtime,
    tracker: f.tracker,
    projectId: "p",
    chatId: "old-chat",
    read: f.read,
    acquire: f.acquire,
  });
  await next.requalifyActive(id);
  await f.incoming("future input");
  assert.equal(f.h.posts.length, 1);
  assert.equal(
    f.s
      .snapshot()
      .deliveries.find((d) => d.source?.messageId === "after failure").status,
    "queued",
  );
});
test("old release alone does not permit a wrong child or a later generation on the same handle", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  f.h.inc = "inc-other";
  await assert.rejects(f.service.activate("new"));
  assert.equal(f.runtime.project("p").terminalHandle, "old");
  f.h.inc = "inc-new";
  await f.service.activate("new");
  f.h.inc = "replacement";
  await f.incoming("during churn");
  f.h.inc = "inc-new";
  await f.runtime.flush();
  assert.equal(f.h.posts.length, 0);
  assert.deepEqual(f.s.snapshot().deliveries.slice(0, 3), f.old);
});
test("input arriving before activation publication stays held even if its intake transaction runs later", async (t) => {
  const f = await fixture(t);
  await f.service.prepare();
  await f.release();
  f.h.tabs = ["new"];
  const held = Promise.withResolvers(),
    entered = Promise.withResolvers();
  f.h.onLocate = () => {
    entered.resolve();
    return held.promise;
  };
  const activate = f.service.activate("new");
  await entered.promise;
  const received = f.incoming("late transaction");
  held.resolve();
  await activate;
  await received;
  assert.equal(f.h.posts.length, 0);
  assert.equal(
    f.s.snapshot().deliveries.at(-1).ownerTerminalWaitReason,
    "transfer_pending",
  );
  await f.incoming("genuinely new");
  assert.equal(f.h.posts.length, 1);
});
