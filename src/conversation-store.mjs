// Service-owned storage. Do not import this module into the Orca plugin worker.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";

function id(value) {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    !value.isWellFormed() ||
    !value.trim() ||
    Buffer.byteLength(value) > 512
  )
    throw new TypeError("Invalid identifier");
  return value;
}
export class ConversationStore {
  #db;
  constructor(file) {
    if (file !== ":memory:") {
      try {
        if (lstatSync(file).isSymbolicLink())
          throw new Error("Symlink database refused");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    this.#db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    const version = this.#db.prepare("PRAGMA user_version").get().user_version;
    if (![0, 1].includes(version)) {
      this.close();
      throw new Error("Unsupported conversation schema version");
    }
    this.#db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS agents (
        project TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(project,id));
      CREATE TABLE IF NOT EXISTS channels (
        project TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('private','group')),
        main_agent TEXT NOT NULL, PRIMARY KEY(project,id),
        FOREIGN KEY(project,main_agent) REFERENCES agents(project,id));
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, channel TEXT NOT NULL, agent TEXT NOT NULL,
        UNIQUE(project,channel,agent),
        FOREIGN KEY(project,channel) REFERENCES channels(project,id),
        FOREIGN KEY(project,agent) REFERENCES agents(project,id));
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        project TEXT NOT NULL, channel TEXT NOT NULL, source_key TEXT NOT NULL,
        conversation TEXT NOT NULL, agent TEXT NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(project,channel,source_key),
        FOREIGN KEY(conversation) REFERENCES conversations(id));
      CREATE INDEX IF NOT EXISTS messages_view ON messages(project,channel,agent,seq);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL REFERENCES messages(id),
        status TEXT NOT NULL CHECK(status IN ('queued','accepted','completed','uncertain')));
      PRAGMA user_version=1;
    `);
  }
  close() {
    if (this.#db) {
      this.#db.close();
      this.#db = null;
    }
  }
  registerAgent({ projectId, agentId }) {
    this.#db
      .prepare("INSERT OR IGNORE INTO agents(project,id) VALUES (?,?)")
      .run(id(projectId), id(agentId));
  }
  registerChannel({ projectId, channelId, kind, mainAgentId }) {
    if (!["private", "group"].includes(kind))
      throw new TypeError("Invalid channel kind");
    const project = id(projectId),
      channel = id(channelId),
      main = id(mainAgentId);
    return this.#transaction(() => {
      const prior = this.#db
        .prepare(
          "SELECT kind,main_agent FROM channels WHERE project=? AND id=?",
        )
        .get(project, channel);
      if (prior && (prior.kind !== kind || prior.main_agent !== main))
        throw new Error("Channel registration conflict");
      this.#db
        .prepare("INSERT OR IGNORE INTO channels VALUES (?,?,?,?)")
        .run(project, channel, kind, main);
    });
  }
  #scope(scope) {
    const project = id(scope.projectId),
      channel = id(scope.channelId),
      agent = id(scope.agentId);
    const found = this.#db
      .prepare(
        `SELECT c.main_agent FROM channels c JOIN agents a ON a.project=c.project
      WHERE c.project=? AND c.id=? AND a.id=?`,
      )
      .get(project, channel, agent);
    if (!found) throw new Error("Invalid conversation scope");
    return {
      project,
      channel,
      agent,
      main: found.main_agent === agent,
      peers: scope.canReadPeers === true,
    };
  }
  #transaction(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
  #conversation(s, agent = s.agent) {
    if (
      !this.#db
        .prepare("SELECT 1 FROM agents WHERE project=? AND id=?")
        .get(s.project, agent)
    )
      throw new Error("Unknown target agent");
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO conversations(id,project,channel,agent) VALUES (?,?,?,?)`,
      )
      .run(randomUUID(), s.project, s.channel, agent);
    return {
      ...this.#db
        .prepare(
          "SELECT id,project,channel,agent FROM conversations WHERE project=? AND channel=? AND agent=?",
        )
        .get(s.project, s.channel, agent),
    };
  }
  conversation(scope) {
    return this.#conversation(this.#scope(scope));
  }
  append(scope, { sourceKey, targetAgentId, actorId, body }) {
    const s = this.#scope(scope),
      source = id(sourceKey),
      target = id(targetAgentId),
      actor = id(actorId);
    // Ingestion is a router capability. Agent-scoped readers cannot impersonate it.
    if (!s.main) throw new Error("Ingestion requires router scope");
    if (
      typeof body !== "string" ||
      body.includes("\0") ||
      !body.isWellFormed() ||
      !body.trim() ||
      Buffer.byteLength(body) > 200000
    )
      throw new TypeError("Message body exceeds supported size or is empty");
    return this.#transaction(() => {
      const prior = this.#db
        .prepare(
          `SELECT m.id,m.agent,m.actor,m.body,t.id AS task
        FROM messages m JOIN tasks t ON t.message=m.id
        WHERE m.project=? AND m.channel=? AND m.source_key=?`,
        )
        .get(s.project, s.channel, source);
      if (prior) {
        if (
          prior.agent !== target ||
          prior.actor !== actor ||
          prior.body !== body
        )
          throw new Error("Canonical message conflict");
        return { messageId: prior.id, taskId: prior.task, duplicate: true };
      }
      const conversation = this.#conversation(s, target),
        messageId = randomUUID(),
        taskId = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO messages(id,project,channel,source_key,conversation,agent,actor,body)
        VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          messageId,
          s.project,
          s.channel,
          source,
          conversation.id,
          target,
          actor,
          body,
        );
      this.#db
        .prepare("INSERT INTO tasks VALUES (?,?,'queued')")
        .run(taskId, messageId);
      return { messageId, taskId, duplicate: false };
    });
  }
  #view(scope, includePeers) {
    const s = this.#scope(scope);
    if (includePeers && !s.main && !s.peers)
      throw new Error("Peer read outside granted scope");
    return { ...s, own: !s.main && !includePeers };
  }
  read(
    scope,
    { after = 0, limit = 50, includePeers = false, maxBytes = 16000 } = {},
  ) {
    const s = this.#view(scope, includePeers);
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new TypeError("Invalid pagination");
    if (!Number.isInteger(maxBytes) || maxBytes < 4096 || maxBytes > 262144)
      throw new TypeError("Invalid context budget");
    const rows = this.#db
      .prepare(
        `SELECT seq,id,conversation,agent,actor,body FROM messages
      WHERE project=? AND channel=? AND seq>? ${s.own ? "AND agent=?" : ""} ORDER BY seq LIMIT ?`,
      )
      .all(s.project, s.channel, after, ...(s.own ? [s.agent] : []), limit + 1);
    const items = [];
    const page = () => ({
      items,
      hasMore: rows.length > items.length,
      nextAfter: items.at(-1)?.seq ?? after,
    });
    for (const row of rows.slice(0, limit)) {
      const item = { ...row };
      items.push(item);
      if (Buffer.byteLength(JSON.stringify(page())) > maxBytes) {
        if (items.length > 1) {
          items.pop();
          break;
        }
        item.bodyBytes = Buffer.byteLength(item.body);
        item.body = null;
        item.needsRead = true;
        if (Buffer.byteLength(JSON.stringify(page())) > maxBytes)
          throw new Error("Context metadata exceeds budget");
      }
    }
    return page();
  }
  message(scope, messageId, { includePeers = false } = {}) {
    const s = this.#view(scope, includePeers);
    const row = this.#db
      .prepare(
        `SELECT seq,id,conversation,agent,actor,body FROM messages
      WHERE project=? AND channel=? AND id=? ${s.own ? "AND agent=?" : ""}`,
      )
      .get(s.project, s.channel, id(messageId), ...(s.own ? [s.agent] : []));
    if (!row) throw new Error("Message outside granted scope");
    return { ...row };
  }
}
