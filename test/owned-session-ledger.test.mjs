import nodeTest from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn, options = {}) =>
  nodeTest(
    name,
    { skip: supported ? false : "Owned ledger requires Node >=24", ...options },
    fn,
  );
const { DatabaseSync } = supported ? await import("node:sqlite") : {};
const { ConversationStore } = supported
  ? await import("../src/conversation-store.mjs")
  : {};
const scope = (channelId = "group", agentId = "child") => ({
  projectId: "p",
  channelId,
  agentId,
});
const fresh = (providerSessionId = "new-thread") => ({
  provider: "codex",
  providerSessionId,
  capabilityVersion: "app-server-test-v1",
  contractVersion: "contract-v1",
  creationReceiptId: `creation:${providerSessionId}`,
  origin: "new-owned",
  accessMode: "read-only",
});
const proof = (s) => ({
  sessionId: s.id,
  generation: s.generation,
  ownershipEpoch: s.ownershipEpoch,
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-owned-sqlite-"));
  const file = join(dir, "service.sqlite"),
    store = new ConversationStore(file);
  const raw = new DatabaseSync(file);
  t.after(async () => {
    store.close();
    raw.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const agentId of ["owner", "child", "peer"])
    store.registerAgent({ projectId: "p", agentId });
  for (const channelId of ["group", "private", "other-group"])
    store.registerChannel({
      projectId: "p",
      channelId,
      kind: channelId === "private" ? "private" : "group",
      mainAgentId: "owner",
    });
  const append = (
    key = "message-1",
    channel = "group",
    agent = "child",
    body = "Current user input 中文",
  ) => {
    const { messageId, taskId } = store.append(scope(channel, "owner"), {
      sourceKey: key,
      targetAgentId: agent,
      actorId: "user",
      body,
    });
    return { messageId, taskId };
  };
  const ctl = store.ownedSessions({ runtimeOwner: "runtime-a" });
  return { dir, file, store, raw, ctl, append };
}
function initialized(f, channel = "group", thread = "new-thread") {
  const session = f.ctl.createSession(scope(channel), fresh(thread));
  f.ctl.confirmContract(scope(channel), proof(session), {
    contractVersion: "contract-v1",
    receiptId: "init-ack",
  });
  return session;
}
function prepared(f, key = "message-1") {
  const input = f.append(key),
    session = initialized(f);
  const { turn } = f.ctl.prepareTurn(scope(), proof(session), {
    ...input,
    references: [],
  });
  return { input, session, turn };
}
function accepted(f) {
  const x = prepared(f);
  f.ctl.markSubmitting(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "request-1",
  });
  f.ctl.acceptTurn(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "request-1",
    providerTurnId: "provider-turn-1",
    receiptId: "accept-1",
  });
  return x;
}
const completion = (x, text = "Final verified result") => ({
  turnId: x.turn.id,
  providerTurnId: "provider-turn-1",
  receiptId: "complete-1",
  result: { text },
});

// Actual v1 table layout, not a v2 database with the version pragma changed.
const v1 = `PRAGMA foreign_keys=ON;
CREATE TABLE agents(project TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(project,id));
CREATE TABLE channels(project TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('private','group')),main_agent TEXT NOT NULL,PRIMARY KEY(project,id),FOREIGN KEY(project,main_agent) REFERENCES agents(project,id));
CREATE TABLE conversations(id TEXT PRIMARY KEY,project TEXT NOT NULL,channel TEXT NOT NULL,agent TEXT NOT NULL,UNIQUE(project,channel,agent),FOREIGN KEY(project,channel) REFERENCES channels(project,id),FOREIGN KEY(project,agent) REFERENCES agents(project,id));
CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,project TEXT NOT NULL,channel TEXT NOT NULL,source_key TEXT NOT NULL,conversation TEXT NOT NULL,agent TEXT NOT NULL,actor TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(project,channel,source_key),FOREIGN KEY(conversation) REFERENCES conversations(id));
CREATE TABLE tasks(id TEXT PRIMARY KEY,message TEXT UNIQUE NOT NULL REFERENCES messages(id),status TEXT NOT NULL CHECK(status IN ('queued','accepted','completed','uncertain')));
INSERT INTO agents VALUES('p','child'); INSERT INTO channels VALUES('p','private','private','child');
INSERT INTO conversations VALUES('legacy-conversation','p','private','child');
INSERT INTO messages VALUES(1,'legacy-message','p','private','external','legacy-conversation','child','human','Retain private legacy content');
INSERT INTO tasks VALUES('legacy-task','legacy-message','accepted'); PRAGMA user_version=1;`;
async function legacy(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-owned-v1-")),
    file = join(dir, "db.sqlite"),
    raw = new DatabaseSync(file);
  raw.exec(v1);
  t.after(async () => {
    raw.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { file, raw };
}

test("v1 migration retains inbox/tasks and never adopts a legacy thread", async (t) => {
  const f = await legacy(t),
    store = new ConversationStore(f.file);
  t.after(() => store.close());
  // Opening the v1 fixture upgrades through the owned ledger to current v5.
  assert.equal(f.raw.prepare("PRAGMA user_version").get().user_version, 5);
  assert.equal(
    store.message(scope("private"), "legacy-message").body,
    "Retain private legacy content",
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id='legacy-task'").get()
      .status,
    "accepted",
  );
  const ctl = store.ownedSessions({ runtimeOwner: "runtime-a" });
  assert.deepEqual(ctl.sessions(scope("private")), []);
  assert.throws(
    () =>
      ctl.createSession(scope("private"), {
        ...fresh("legacy-id"),
        origin: "legacy",
      }),
    /new-owned|origin/,
  );
  assert.equal(
    f.raw.prepare("SELECT count(*) n FROM owned_sessions").get().n,
    0,
  );
});

test("migration DDL failure rolls back all new tables and schema version", async (t) => {
  const f = await legacy(t);
  f.raw.exec("CREATE VIEW managed_turns AS SELECT 1 AS placeholder");
  assert.throws(() => new ConversationStore(f.file));
  assert.equal(f.raw.prepare("PRAGMA user_version").get().user_version, 1);
  assert.equal(
    f.raw
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='owned_sessions'",
      )
      .get().n,
    0,
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks").get().status,
    "accepted",
  );
});

test("physical provider identity is unique across private/group/peer/project audiences", async (t) => {
  const f = await fixture(t),
    s = f.ctl.createSession(scope(), fresh());
  for (const audience of [
    scope("private"),
    scope("other-group"),
    scope("group", "peer"),
  ])
    assert.throws(
      () => f.ctl.createSession(audience, fresh()),
      /UNIQUE|identity|bound/,
    );
  f.store.registerAgent({ projectId: "other", agentId: "child" });
  f.store.registerChannel({
    projectId: "other",
    channelId: "private",
    kind: "private",
    mainAgentId: "child",
  });
  assert.throws(
    () =>
      f.ctl.createSession(
        { projectId: "other", channelId: "private", agentId: "child" },
        fresh(),
      ),
    /UNIQUE|identity|bound/,
  );
  assert.equal(s.channelKind, "group");
  assert.throws(
    () =>
      f.ctl.confirmContract(scope("private"), proof(s), {
        contractVersion: "contract-v1",
        receiptId: "bad",
      }),
    /scope|audience/,
  );
});

test("two real SQLite connections cannot acquire two active writers or take a quiet owner", async (t) => {
  const f = await fixture(t),
    other = new ConversationStore(f.file);
  t.after(() => other.close());
  const s = f.ctl.createSession(scope(), fresh());
  const b = other.ownedSessions({ runtimeOwner: "runtime-b" });
  assert.throws(
    () => b.createSession(scope(), fresh("second-thread")),
    /active|writer|UNIQUE/,
  );
  assert.throws(
    () =>
      b.confirmContract(scope(), proof(s), {
        contractVersion: "contract-v1",
        receiptId: "init-b",
      }),
    /owner/,
  );
  assert.throws(
    () =>
      b.confirmStopped(scope(), proof(s), {
        providerSessionId: s.providerSessionId,
        receiptId: "invented-timeout",
        kind: "lease-expired",
      }),
    /owner|physical/i,
  );
  assert.deepEqual(b.sessions(scope()), []);
  assert.equal(f.ctl.sessions(scope())[0].ownershipEpoch, 1);
});

test("contract requires explicit matching initialization receipt and is idempotent", async (t) => {
  const f = await fixture(t),
    input = f.append(),
    s = f.ctl.createSession(scope(), fresh());
  assert.throws(
    () => f.ctl.prepareTurn(scope(), proof(s), { ...input, references: [] }),
    /contract/,
  );
  assert.throws(
    () =>
      f.ctl.confirmContract(scope(), proof(s), {
        contractVersion: "wrong",
        receiptId: "wrong",
      }),
    /contract/,
  );
  f.store.read(scope()); // A read cannot establish provider initialization.
  assert.equal(f.ctl.sessions(scope())[0].contractConfirmed, false);
  const ack = { contractVersion: "contract-v1", receiptId: "init-ack" };
  f.ctl.confirmContract(scope(), proof(s), ack);
  assert.equal(f.ctl.confirmContract(scope(), proof(s), ack).duplicate, true);
  assert.throws(
    () =>
      f.ctl.confirmContract(scope(), proof(s), {
        ...ack,
        receiptId: "conflicting-init",
      }),
    /conflict/,
  );
});

test("fixed input snapshot permits same-conversation authorized references and never capabilities", async (t) => {
  const f = await fixture(t),
    input = f.append("current"),
    ref = f.append("reference"),
    s = initialized(f);
  const references = [
    {
      messageId: ref.messageId,
      version: 1,
      authorizationId: "grant-record",
      authorizationVersion: 7,
    },
  ];
  const args = { taskId: input.taskId, messageId: input.messageId, references };
  const a = f.ctl.prepareTurn(scope(), proof(s), args);
  references[0].version = 99;
  assert.equal(a.turn.input.current.body, "Current user input 中文");
  assert.equal(a.turn.input.references[0].version, 1);
  assert.equal(a.turn.input.references[0].authorizationVersion, 7);
  assert.equal("body" in a.turn.input.references[0], false);
  assert.equal(
    f.ctl.prepareTurn(scope(), proof(s), {
      ...args,
      references: a.turn.input.references,
    }).duplicate,
    true,
  );
  assert.throws(
    () => f.ctl.prepareTurn(scope(), proof(s), { ...args, references }),
    /version|snapshot/,
  );
  assert.throws(
    () =>
      f.ctl.prepareTurn(scope(), proof(s), {
        ...args,
        token: "FAKE_CAPABILITY",
      }),
    /field|argument/,
  );
  assert.throws(
    () =>
      f.ctl.prepareTurn(scope(), proof(s), {
        ...args,
        references: [{ ...a.turn.input.references[0], capability: "FAKE" }],
      }),
    /field|argument/,
  );
});

test("foreign conversation task, message and reference never become a managed input", async (t) => {
  const f = await fixture(t),
    own = f.append(),
    foreign = f.append("foreign", "private"),
    peer = f.append("peer", "group", "peer"),
    s = initialized(f);
  for (const bad of [foreign, peer]) {
    assert.throws(
      () => f.ctl.prepareTurn(scope(), proof(s), { ...bad, references: [] }),
      /scope|conversation|task/,
    );
    assert.throws(
      () =>
        f.ctl.prepareTurn(scope(), proof(s), {
          taskId: own.taskId,
          messageId: bad.messageId,
          references: [],
        }),
      /task|message/,
    );
    assert.throws(
      () =>
        f.ctl.prepareTurn(scope(), proof(s), {
          ...own,
          references: [
            {
              messageId: bad.messageId,
              version: 1,
              authorizationId: "untrusted",
              authorizationVersion: 1,
            },
          ],
        }),
      /scope|conversation/,
    );
  }
  assert.equal(
    f.raw.prepare("SELECT count(*) n FROM managed_turns").get().n,
    0,
  );
});

test("preparation and HTTP-style reads do not advance acceptance, only real turn acknowledgement does", async (t) => {
  const f = await fixture(t),
    x = prepared(f);
  let s = f.ctl.sessions(scope())[0];
  assert.equal(s.preparedCursor, x.turn.input.current.seq);
  assert.equal(s.acceptedCursor, 0);
  f.store.read(scope());
  f.store.message(scope(), x.input.messageId);
  const claim = f.ctl.markSubmitting(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "request-1",
  });
  assert.equal(claim.shouldSubmit, true);
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
      .status,
    "uncertain",
  );
  assert.equal(
    f.ctl.markSubmitting(scope(), proof(x.session), {
      turnId: x.turn.id,
      submissionId: "request-1",
    }).shouldSubmit,
    false,
  );
  assert.throws(
    () =>
      f.ctl.acceptTurn(scope(), proof(x.session), {
        turnId: x.turn.id,
        submissionId: "request-1",
        receiptId: "http-read",
      }),
    /identifier|providerTurnId|argument/,
  );
  assert.equal(f.ctl.sessions(scope())[0].acceptedCursor, 0);
  f.ctl.acceptTurn(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "request-1",
    providerTurnId: "turn-real",
    receiptId: "provider-accepted",
  });
  s = f.ctl.sessions(scope())[0];
  assert.equal(s.acceptedCursor, x.turn.input.current.seq);
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
      .status,
    "accepted",
  );
});

for (const state of ["prepared", "submitting", "accepted", "uncertain"]) {
  test(`restart preserves ${state} and never grants an external resubmit or second writer`, async (t) => {
    const f = await fixture(t),
      x = prepared(f);
    if (state !== "prepared")
      f.ctl.markSubmitting(scope(), proof(x.session), {
        turnId: x.turn.id,
        submissionId: "request-1",
      });
    if (state === "accepted")
      f.ctl.acceptTurn(scope(), proof(x.session), {
        turnId: x.turn.id,
        submissionId: "request-1",
        providerTurnId: "real-turn",
        receiptId: "accepted",
      });
    if (state === "uncertain")
      f.ctl.markUncertain(scope(), proof(x.session), {
        turnId: x.turn.id,
        reason: "submission_unknown",
      });
    f.store.close();
    const reopened = new ConversationStore(f.file);
    t.after(() => reopened.close());
    const ctl = reopened.ownedSessions({ runtimeOwner: "runtime-a" });
    assert.equal(ctl.turn(scope(), proof(x.session), x.turn.id).status, state);
    assert.equal(ctl.unsettled(scope(), proof(x.session)).length, 1);
    const { messageId, taskId } = reopened.append(scope("group", "owner"), {
      sourceKey: "second",
      targetAgentId: "child",
      actorId: "human",
      body: "second",
    });
    const input = { messageId, taskId };
    assert.throws(
      () =>
        ctl.prepareTurn(scope(), proof(x.session), {
          ...input,
          references: [],
        }),
      /writer|UNIQUE/,
    );
    if (state !== "prepared") {
      if (state === "submitting")
        assert.equal(
          ctl.markSubmitting(scope(), proof(x.session), {
            turnId: x.turn.id,
            submissionId: "request-1",
          }).shouldSubmit,
          false,
        );
      else
        assert.throws(
          () =>
            ctl.markSubmitting(scope(), proof(x.session), {
              turnId: x.turn.id,
              submissionId: "new-request",
            }),
          /state|submission|transition/,
        );
    }
    assert.notEqual(
      f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
        .status,
      state === "prepared" ? "accepted" : "queued",
    );
  });
}

test("result plus logical outbox and task completion commit atomically and duplicate receipts are idempotent", async (t) => {
  const f = await fixture(t),
    x = accepted(f);
  f.raw.exec(
    "CREATE TRIGGER fail_outbox BEFORE INSERT ON managed_outbox BEGIN SELECT RAISE(ABORT,'OUTBOX_FAILURE'); END",
  );
  assert.throws(
    () => f.ctl.completeTurn(scope(), proof(x.session), completion(x)),
    /OUTBOX_FAILURE/,
  );
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
    "accepted",
  );
  assert.equal(
    f.raw.prepare("SELECT count(*) n FROM managed_results").get().n,
    0,
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
      .status,
    "accepted",
  );
  f.raw.exec("DROP TRIGGER fail_outbox");
  const first = f.ctl.completeTurn(scope(), proof(x.session), completion(x));
  assert.equal(first.outbox.result.text, "Final verified result");
  assert.deepEqual(first.outbox.target, {
    projectId: "p",
    channelId: "group",
    agentId: "child",
    conversationId: x.session.conversationId,
  });
  assert.equal(
    f.ctl.completeTurn(scope(), proof(x.session), completion(x)).duplicate,
    true,
  );
  assert.equal(
    f.raw.prepare("SELECT count(*) n FROM managed_outbox").get().n,
    1,
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
      .status,
    "completed",
  );
  assert.throws(
    () =>
      f.ctl.completeTurn(
        scope(),
        proof(x.session),
        completion(x, "conflicting final"),
      ),
    /conflict/,
  );
  f.store.close();
  const reopened = new ConversationStore(f.file);
  t.after(() => reopened.close());
  assert.equal(
    reopened
      .ownedSessions({ runtimeOwner: "runtime-a" })
      .outbox(scope(), proof(x.session), x.turn.id).result.text,
    "Final verified result",
  );
});

test("acceptance rollback cannot advance a cursor or task and conflicting provider identities are rejected", async (t) => {
  const f = await fixture(t),
    x = prepared(f);
  f.ctl.markSubmitting(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "request-1",
  });
  f.raw.exec(
    "CREATE TRIGGER fail_accept BEFORE UPDATE OF status ON tasks WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'ACCEPT_FAILURE'); END",
  );
  const ack = {
    turnId: x.turn.id,
    submissionId: "request-1",
    providerTurnId: "real-turn",
    receiptId: "real-ack",
  };
  assert.throws(
    () => f.ctl.acceptTurn(scope(), proof(x.session), ack),
    /ACCEPT_FAILURE/,
  );
  assert.equal(f.ctl.sessions(scope())[0].acceptedCursor, 0);
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
    "submitting",
  );
  f.raw.exec("DROP TRIGGER fail_accept");
  f.ctl.acceptTurn(scope(), proof(x.session), ack);
  assert.equal(
    f.ctl.acceptTurn(scope(), proof(x.session), ack).duplicate,
    true,
  );
  assert.throws(
    () =>
      f.ctl.acceptTurn(scope(), proof(x.session), {
        ...ack,
        providerTurnId: "other-turn",
      }),
    /conflict/,
  );
  assert.throws(
    () =>
      f.ctl.completeTurn(scope(), proof(x.session), {
        ...completion(x),
        providerTurnId: "other-turn",
      }),
    /provider|conflict/,
  );
});

test("physical stop fences old epochs without inventing task failure or reusing the provider identity", async (t) => {
  const f = await fixture(t),
    x = accepted(f);
  assert.throws(
    () =>
      f.ctl.confirmStopped(scope(), proof(x.session), {
        providerSessionId: "new-thread",
        kind: "lease-expired",
        receiptId: "timeout",
      }),
    /physical/i,
  );
  const stopped = f.ctl.confirmStopped(scope(), proof(x.session), {
    providerSessionId: "new-thread",
    kind: "physical-process-stopped",
    receiptId: "verified-exit",
  });
  assert.equal(stopped.ownershipEpoch, 2);
  assert.equal(
    f.ctl.turn(scope(), proof(stopped), x.turn.id).status,
    "uncertain",
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
      .status,
    "uncertain",
  );
  assert.throws(
    () => f.ctl.completeTurn(scope(), proof(x.session), completion(x)),
    /owner|epoch|released/,
  );
  assert.throws(
    () => f.ctl.createSession(scope(), fresh()),
    /identity|UNIQUE|bound/,
  );
  const next = f.ctl.createSession(scope(), fresh("brand-new-thread"));
  assert.equal(next.generation, 2);
  assert.equal(next.contractConfirmed, false);
  assert.throws(
    () =>
      f.ctl.acceptTurn(scope(), proof(next), {
        turnId: x.turn.id,
        submissionId: "request-1",
        providerTurnId: "provider-turn-1",
        receiptId: "late",
      }),
    /session|generation|scope/,
  );
});

for (const status of ["failed", "interrupted"]) {
  test(`only a correlated provider ${status} receipt frees the writer without reporting success`, async (t) => {
    const f = await fixture(t),
      x = accepted(f);
    f.ctl.endTurn(scope(), proof(x.session), {
      turnId: x.turn.id,
      providerTurnId: "provider-turn-1",
      receiptId: `terminal-${status}`,
      status,
    });
    assert.equal(
      f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
      status,
    );
    assert.equal(f.ctl.outbox(scope(), proof(x.session), x.turn.id), null);
    assert.equal(
      f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
        .status,
      "uncertain",
    );
    const next = f.append("next");
    f.ctl.prepareTurn(scope(), proof(x.session), { ...next, references: [] });
  });
}

test("two connections return only one provider submit permission and preserve duplicate input after acceptance", async (t) => {
  const f = await fixture(t),
    x = prepared(f),
    second = new ConversationStore(f.file);
  t.after(() => second.close());
  const b = second.ownedSessions({ runtimeOwner: "runtime-a" });
  const args = { turnId: x.turn.id, submissionId: "one-provider-call" };
  assert.equal(
    f.ctl.markSubmitting(scope(), proof(x.session), args).shouldSubmit,
    true,
  );
  assert.equal(
    b.markSubmitting(scope(), proof(x.session), args).shouldSubmit,
    false,
  );
  assert.throws(
    () =>
      b.markSubmitting(scope(), proof(x.session), {
        ...args,
        submissionId: "repeat-call",
      }),
    /submission|state/,
  );
  const ack = { ...args, providerTurnId: "exact-turn", receiptId: "real-ack" };
  b.acceptTurn(scope(), proof(x.session), ack);
  assert.equal(
    f.ctl.acceptTurn(scope(), proof(x.session), ack).duplicate,
    true,
  );
  assert.equal(
    b.prepareTurn(scope(), proof(x.session), { ...x.input, references: [] })
      .turn.status,
    "accepted",
  );
  const next = f.append("different-task");
  assert.throws(
    () => b.prepareTurn(scope(), proof(x.session), { ...next, references: [] }),
    /writer|UNIQUE/,
  );
});

test("prepare rollback cannot reserve a task/writer or advance the prepared cursor", async (t) => {
  const f = await fixture(t),
    input = f.append(),
    session = initialized(f);
  f.raw.exec(
    "CREATE TRIGGER fail_prepare BEFORE INSERT ON managed_turns BEGIN SELECT RAISE(ABORT,'PREPARE_FAILURE'); END",
  );
  assert.throws(
    () =>
      f.ctl.prepareTurn(scope(), proof(session), { ...input, references: [] }),
    /PREPARE_FAILURE/,
  );
  assert.equal(f.ctl.sessions(scope())[0].preparedCursor, 0);
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(input.taskId)
      .status,
    "queued",
  );
  f.raw.exec("DROP TRIGGER fail_prepare");
  assert.equal(
    f.ctl.prepareTurn(scope(), proof(session), { ...input, references: [] })
      .duplicate,
    false,
  );
});

test("physical-stop transaction rollback cannot free a writer or increment its epoch", async (t) => {
  const f = await fixture(t),
    x = accepted(f);
  f.raw.exec(
    "CREATE TRIGGER fail_release BEFORE UPDATE OF state ON owned_sessions WHEN NEW.state='released' BEGIN SELECT RAISE(ABORT,'STOP_FAILURE'); END",
  );
  const evidence = {
    kind: "physical-process-stopped",
    providerSessionId: "new-thread",
    receiptId: "verified-exit",
  };
  assert.throws(
    () => f.ctl.confirmStopped(scope(), proof(x.session), evidence),
    /STOP_FAILURE/,
  );
  const current = f.ctl.sessions(scope())[0];
  assert.equal(current.ownershipEpoch, 1);
  assert.equal(current.state, "active");
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
    "accepted",
  );
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).writerHeld,
    true,
  );
  f.raw.exec("DROP TRIGGER fail_release");
  assert.equal(
    f.ctl.confirmStopped(scope(), proof(x.session), evidence).ownershipEpoch,
    2,
  );
});

test("a provider receipt cannot be reused for a different turn or event kind", async (t) => {
  const f = await fixture(t),
    x = accepted(f);
  assert.throws(
    () =>
      f.ctl.completeTurn(scope(), proof(x.session), {
        ...completion(x),
        receiptId: "accept-1",
      }),
    /receipt conflict/,
  );
  f.ctl.completeTurn(scope(), proof(x.session), completion(x));
  const nextInput = f.append("next");
  const { turn } = f.ctl.prepareTurn(scope(), proof(x.session), {
    ...nextInput,
    references: [],
  });
  f.ctl.markSubmitting(scope(), proof(x.session), {
    turnId: turn.id,
    submissionId: "second-request",
  });
  assert.throws(
    () =>
      f.ctl.acceptTurn(scope(), proof(x.session), {
        turnId: turn.id,
        submissionId: "second-request",
        providerTurnId: "second-provider-turn",
        receiptId: "accept-1",
      }),
    /receipt conflict/,
  );
  assert.throws(
    () =>
      f.ctl.acceptTurn(scope(), proof(x.session), {
        turnId: turn.id,
        submissionId: "second-request",
        providerTurnId: "provider-turn-1",
        receiptId: "other-accept",
      }),
    /UNIQUE/,
  );
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), turn.id).status,
    "submitting",
  );
});

test("unknown submission can settle only through a real correlated acceptance/final, never time or a new request", async (t) => {
  const f = await fixture(t),
    x = prepared(f);
  f.ctl.markSubmitting(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "lost-ack-request",
  });
  f.ctl.markUncertain(scope(), proof(x.session), {
    turnId: x.turn.id,
    reason: "submission_unknown",
  });
  assert.throws(
    () =>
      f.ctl.endTurn(scope(), proof(x.session), {
        turnId: x.turn.id,
        providerTurnId: "guessed-turn",
        receiptId: "timer",
        status: "failed",
      }),
    /identity/,
  );
  assert.throws(
    () =>
      f.ctl.markUncertain(scope(), proof(x.session), {
        turnId: x.turn.id,
        reason: "no-output-for-a-while",
      }),
    /reason/,
  );
  assert.throws(
    () =>
      f.ctl.markSubmitting(scope(), proof(x.session), {
        turnId: x.turn.id,
        submissionId: "retry",
      }),
    /state/,
  );
  f.ctl.acceptTurn(scope(), proof(x.session), {
    turnId: x.turn.id,
    submissionId: "lost-ack-request",
    providerTurnId: "provider-turn-1",
    receiptId: "reconciled-provider-ack",
  });
  f.ctl.markUncertain(scope(), proof(x.session), {
    turnId: x.turn.id,
    reason: "connection_lost",
  });
  assert.equal(
    f.ctl.completeTurn(scope(), proof(x.session), completion(x)).turn.status,
    "completed",
  );
});

test("old owner or epoch cannot change accepted/final records through a second connection", async (t) => {
  const f = await fixture(t),
    x = accepted(f),
    other = new ConversationStore(f.file);
  t.after(() => other.close());
  const b = other.ownedSessions({ runtimeOwner: "runtime-b" });
  assert.throws(
    () => b.completeTurn(scope(), proof(x.session), completion(x)),
    /owner/,
  );
  assert.throws(
    () =>
      f.ctl.completeTurn(
        scope(),
        { ...proof(x.session), ownershipEpoch: 2 },
        completion(x),
      ),
    /epoch/,
  );
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
    "accepted",
  );
  assert.equal(f.ctl.outbox(scope(), proof(x.session), x.turn.id), null);
});

test("snapshot survives canonical changes without silently preparing changed input", async (t) => {
  const f = await fixture(t),
    x = prepared(f);
  f.raw
    .prepare("UPDATE messages SET body=? WHERE id=?")
    .run("changed canonical value", x.input.messageId);
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), x.turn.id).input.current.body,
    "Current user input 中文",
  );
  assert.throws(
    () =>
      f.ctl.prepareTurn(scope(), proof(x.session), {
        ...x.input,
        references: [],
      }),
    /snapshot conflict/,
  );
});

test("read-only origin and creation proof are retained and a creation receipt cannot cover two audiences", async (t) => {
  const f = await fixture(t),
    s = f.ctl.createSession(scope(), fresh());
  assert.equal(s.origin, "new-owned");
  assert.equal(s.accessMode, "read-only");
  assert.throws(
    () =>
      f.ctl.createSession(scope("private"), {
        ...fresh("other-session"),
        creationReceiptId: s.creationReceiptId,
      }),
    /UNIQUE/,
  );
  assert.throws(
    () =>
      f.ctl.createSession(scope("private"), {
        ...fresh("write-session"),
        accessMode: "write",
      }),
    /read-only/,
  );
  assert.throws(
    () =>
      f.store.ownedSessions({ runtimeOwner: "runtime-a", capability: "FAKE" }),
    /field/,
  );
});

test("a provider label alias cannot bind the same physical session ID to another audience", async (t) => {
  const f = await fixture(t);
  f.ctl.createSession(scope(), fresh("same-physical-id"));
  assert.throws(
    () =>
      f.ctl.createSession(scope("private"), {
        ...fresh("same-physical-id"),
        provider: "provider-alias",
      }),
    /UNIQUE|identity|bound/,
  );
});

test(
  "simultaneous controller processes receive exactly one durable submit permission",
  async (t) => {
    const { fork } = await import("node:child_process");
    const { writeFile } = await import("node:fs/promises");
    const f = await fixture(t),
      x = prepared(f);
    const runner = join(f.dir, "sqlite-contender.mjs");
    await writeFile(
      runner,
      `
    import { ConversationStore } from ${JSON.stringify(new URL("../src/conversation-store.mjs", import.meta.url).href)};
    const store = new ConversationStore(process.argv[2]);
    process.send({ready:true});
    process.once('message', ({scope,proof,args}) => {
      try {
        const answer=store.ownedSessions({runtimeOwner:'runtime-a'}).markSubmitting(scope,proof,args);
        store.close(); process.send({permission:answer.shouldSubmit},()=>process.exit(0));
      } catch(error) {store.close();process.send({error:String(error)},()=>process.exit(1));}
    });
  `,
    );
    const contenders = await Promise.all(
      [0, 1].map(() => ledgerContender(runner, [f.file])),
    );
    let results;
    try {
      await Promise.all(contenders.map((c) => c.started));
      for (const c of contenders)
        c.child.send({
          scope: scope(),
          proof: proof(x.session),
          args: { turnId: x.turn.id, submissionId: "same-actual-request" },
        });
      results = await Promise.all(contenders.map((c) => c.completed));
    } finally {
      await Promise.allSettled(contenders.map((c) => c.stop()));
      await Promise.allSettled(
        contenders.flatMap((c) => [c.started, c.completed]),
      );
    }

    assert.deepEqual(results.map((r) => r.permission).sort(), [false, true]);
    assert.equal(
      f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
      "submitting",
    );
  },
  { timeout: 20000 },
);

test("physical stop before submission interrupts prepared work without advancing accepted cursor", async (t) => {
  const f = await fixture(t),
    x = prepared(f);
  const released = f.ctl.confirmStopped(scope(), proof(x.session), {
    kind: "physical-process-stopped",
    providerSessionId: "new-thread",
    receiptId: "real-exit",
  });
  const turn = f.ctl.turn(scope(), proof(released), x.turn.id);
  assert.equal(turn.status, "interrupted");
  assert.equal(turn.writerHeld, false);
  assert.equal(released.acceptedCursor, 0);
  assert.equal(f.ctl.outbox(scope(), proof(released), x.turn.id), null);
});

test("a submission correlation ID cannot be reused for another managed task", async (t) => {
  const f = await fixture(t),
    x = accepted(f);
  f.ctl.completeTurn(scope(), proof(x.session), completion(x));
  const input = f.append("next");
  const { turn } = f.ctl.prepareTurn(scope(), proof(x.session), {
    ...input,
    references: [],
  });
  assert.throws(
    () =>
      f.ctl.markSubmitting(scope(), proof(x.session), {
        turnId: turn.id,
        submissionId: "request-1",
      }),
    /UNIQUE|submission.*conflict/,
  );
  assert.equal(
    f.ctl.turn(scope(), proof(x.session), turn.id).status,
    "prepared",
  );
  assert.equal(
    f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(input.taskId)
      .status,
    "queued",
  );
});

for (const boundary of [
  "submitting",
  "accepted",
  "completed",
  "uncertain",
  "stopped",
]) {
  test(`managed ${boundary} cannot clobber a task completed by another controller path`, async (t) => {
    const f = await fixture(t);
    const x = ["submitting", "accepted"].includes(boundary)
      ? prepared(f)
      : accepted(f);
    if (boundary === "accepted")
      f.ctl.markSubmitting(scope(), proof(x.session), {
        turnId: x.turn.id,
        submissionId: "request-1",
      });
    f.raw
      .prepare("UPDATE tasks SET status='completed' WHERE id=?")
      .run(x.input.taskId);
    const previous = f.ctl.turn(scope(), proof(x.session), x.turn.id).status;
    const call =
      boundary === "submitting"
        ? () =>
            f.ctl.markSubmitting(scope(), proof(x.session), {
              turnId: x.turn.id,
              submissionId: "new-request",
            })
        : boundary === "accepted"
          ? () =>
              f.ctl.acceptTurn(scope(), proof(x.session), {
                turnId: x.turn.id,
                submissionId: "request-1",
                providerTurnId: "new-ack",
                receiptId: "new-real-ack",
              })
          : boundary === "completed"
            ? () => f.ctl.completeTurn(scope(), proof(x.session), completion(x))
            : boundary === "uncertain"
              ? () =>
                  f.ctl.markUncertain(scope(), proof(x.session), {
                    turnId: x.turn.id,
                    reason: "connection_lost",
                  })
              : () =>
                  f.ctl.confirmStopped(scope(), proof(x.session), {
                    providerSessionId: "new-thread",
                    kind: "physical-process-stopped",
                    receiptId: "real-exit",
                  });
    assert.throws(call, /task.*conflict/i);
    assert.equal(
      f.ctl.turn(scope(), proof(x.session), x.turn.id).status,
      previous,
    );
    assert.equal(
      f.raw.prepare("SELECT status FROM tasks WHERE id=?").get(x.input.taskId)
        .status,
      "completed",
    );
    assert.equal(f.ctl.outbox(scope(), proof(x.session), x.turn.id), null);
  });
}

// Every promise is observed immediately: one failed peer cannot leak concurrent
// rejections while its sibling is still running or waiting for permission.
async function ledgerContender(runner, args = [], options = {}) {
  const { fork } = await import("node:child_process");
  const child = fork(runner, args, {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    ...options,
  });
  let stderr = "",
    result,
    ready = false,
    start,
    failStart,
    finish,
    failFinish;
  const started = new Promise((resolve, reject) => {
    start = resolve;
    failStart = reject;
  });
  const completed = new Promise((resolve, reject) => {
    finish = resolve;
    failFinish = reject;
  });
  started.catch(() => {});
  completed.catch(() => {});
  const fail = (error) => {
    failStart(error);
    failFinish(error);
  };
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  child.once("error", fail);
  child.on("message", (m) => {
    if (m.ready) {
      ready = true;
      start();
    } else result = m;
  });
  const closed = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      if (code !== 0 || !ready || !result)
        fail(new Error(`SQLite contender closed ${code}/${signal}: ${stderr}`));
      else finish(result);
      resolve();
    }),
  );
  const deadline = setTimeout(() => {
    fail(new Error(`SQLite contender deadline: ${stderr}`));
    child.kill("SIGKILL");
  }, 12000);
  return {
    child,
    started,
    completed,
    async stop() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await closed;
    },
  };
}

test("contender pre-ready failure rejects both promises with bounded stderr and settles teardown", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const f = await fixture(t),
    runner = join(f.dir, "failed-contender.mjs");
  await writeFile(
    runner,
    `process.stderr.write('x'.repeat(20000)+'TAIL'); process.exit(9);`,
  );
  const peer = await ledgerContender(runner);
  try {
    const results = await Promise.allSettled([peer.started, peer.completed]);
    for (const r of results) {
      assert.equal(r.status, "rejected");
      assert.match(r.reason.message, /9.*TAIL/s);
      assert.ok(r.reason.message.length < 8500);
    }
  } finally {
    await peer.stop();
  }
});

test("contender spawn error rejects readiness and completion and confirms close", async (t) => {
  const f = await fixture(t);
  const peer = await ledgerContender(join(f.dir, "unused.mjs"), [], {
    execPath: join(f.dir, "missing-node"),
  });
  try {
    const results = await Promise.allSettled([peer.started, peer.completed]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, "ENOENT");
    }
  } finally {
    await peer.stop();
  }
});
