// Loaded only into the owned ContextWorker of the prompt-history fixture.
// Observe its one ConversationStore connection, then restore the intrinsic.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const project = "p";
const channel = "group:FIXTURE-NEW-GROUP";
const agent = "owner";
const peer = "router-peer";
const expected = process.env.CINGCING_TEST_PROMPT_HISTORY_DB;
const fixtureProvider = fileURLToPath(
  new URL("./codex-interactive-app-server.mjs", import.meta.url),
);
const turnWireBytes = [];
const spawn = childProcess.spawn;
childProcess.spawn = function (executable, args, options) {
  const child = Reflect.apply(spawn, this, [executable, args, options]);
  if (executable === fixtureProvider && args.includes("app-server")) {
    const write = child.stdin.write;
    child.stdin.write = function (chunk, ...rest) {
      const result = Reflect.apply(write, this, [chunk, ...rest]);
      if (
        turnWireBytes.length < 3 &&
        typeof chunk === "string" &&
        JSON.parse(chunk).method === "turn/start"
      )
        turnWireBytes.push(Buffer.byteLength(chunk));
      return result;
    };
  }
  return child;
};
syncBuiltinESMExports();

const exec = DatabaseSync.prototype.exec;
let db,
  seeded = false;
DatabaseSync.prototype.exec = function (sql) {
  if (sql === "PRAGMA busy_timeout=5000;") {
    const file = this.prepare("PRAGMA database_list")
      .all()
      .find((x) => x.name === "main")?.file;
    assert.equal(realpathSync(file), realpathSync(expected));
    db = this;
    DatabaseSync.prototype.exec = exec;
  }
  return Reflect.apply(exec, this, [sql]);
};

function seed(count) {
  assert(!seeded && (count === 100 || count === 1000));
  db.exec("BEGIN IMMEDIATE");
  try {
    const same = db
      .prepare(
        `
      SELECT c.id FROM managed_enrollments e JOIN conversations c ON c.id=e.conversation
      WHERE c.project=? AND c.channel=? AND c.agent=?
    `,
      )
      .all(project, channel, agent);
    assert.equal(
      same.length,
      1,
      "the original selected audience must already be enrolled",
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
      0,
    );
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM messages WHERE conversation=?")
        .get(same[0].id).n,
      0,
    );
    const insert = db.prepare(`
      INSERT INTO messages(id,project,channel,source_key,conversation,agent,actor,body)
      VALUES(?,?,?,?,?,?,?,?)
    `);
    let first, second;
    for (let index = 0; index < count; index++) {
      const id = randomUUID();
      const body =
        index === 0
          ? "HISTORICAL_LONG_FIXTURE " + "汉".repeat(3000)
          : "HISTORICAL_FIXTURE_" + index + " ".padEnd(250, "h");
      const result = insert.run(
        id,
        project,
        channel,
        "fixture-history-" + index,
        same[0].id,
        agent,
        "SYNTHETIC-HISTORY-ACTOR",
        body,
      );
      if (index === 0) first = { id, seq: result.lastInsertRowid, body };
      if (index === 1) second = { id, seq: result.lastInsertRowid, body };
    }
    const peerConversation = randomUUID();
    const peerId = randomUUID();
    db.prepare(
      "INSERT INTO conversations(id,project,channel,agent) VALUES(?,?,?,?)",
    ).run(peerConversation, project, channel, peer);
    const peerMessage = insert.run(
      peerId,
      project,
      channel,
      "fixture-same-group-peer",
      peerConversation,
      peer,
      "SYNTHETIC-PEER-ACTOR",
      "PRIVATE_FIXTURE_SAME_GROUP_PEER_CANARY",
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.exec("COMMIT");
    seeded = true;
    return { first, second, peerId, peerSeq: peerMessage.lastInsertRowid };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function observe() {
  return {
    turnWireBytes: turnWireBytes.slice(),
    selectedMessages: db
      .prepare(
        "SELECT count(*) n FROM messages WHERE project=? AND channel=? AND agent=?",
      )
      .get(project, channel, agent).n,
    seededMessages: db
      .prepare(
        "SELECT count(*) n FROM messages WHERE project=? AND channel=? AND agent=? AND actor='SYNTHETIC-HISTORY-ACTOR'",
      )
      .get(project, channel, agent).n,
    dispatches: db
      .prepare("SELECT source_key FROM managed_dispatches ORDER BY rowid")
      .all()
      .map((x) => x.source_key),
    sent: db
      .prepare("SELECT count(*) n FROM managed_deliveries WHERE state='sent'")
      .get().n,
    deliveries: db
      .prepare(
        `
      SELECT d.source_key AS sourceKey, t.provider_turn AS providerTurn, y.state, y.attempt_id AS attemptId,
             y.receipt_id AS receiptId, d.message AS messageId, m.seq
      FROM managed_deliveries y JOIN managed_outbox o ON o.id=y.outbox_id
      JOIN managed_turns t ON t.id=o.turn_id JOIN managed_dispatches d ON d.id=y.dispatch
      JOIN messages m ON m.id=d.message ORDER BY o.seq
    `,
      )
      .all(),
  };
}

assert(expected && process.send, "test-only owned worker");
process.on("message", (message) => {
  const request = message?.promptHistoryFixture;
  if (
    !request ||
    typeof request.nonce !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(request.nonce)
  )
    return;
  let evidence;
  try {
    assert(db);
    if (request.action === "seed") evidence = seed(request.count);
    else if (request.action === "observe") evidence = observe();
    else throw Error("Unknown fixture action");
  } catch (error) {
    evidence = { fixtureError: error.message };
  }
  process.send(
    { promptHistoryFixture: { nonce: request.nonce, evidence } },
    () => {},
  );
});
