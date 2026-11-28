import { inspectIndependentStartupFailure, inspectPredecessor, inspectRetiredTail } from "./owner-pilot-successor-ledger.mjs";
import {
  ManagedOutboundStore,
  migrateManagedOutbound,
  joinManagedDelivery,
} from "./managed-outbound-store.mjs";
// Service-owned storage. Do not import this module into the Orca plugin worker.
import {
  ManagedExecutorStore,
  migrateManagedExecutor,
  migrateRestrictedLogins,
  assertManagedGenericAdmissionAllowed,
} from "./managed-executor-store.mjs";
import { independentApproval, independentLoginRenewal, independentApprovals, isIndependentApproval, ownerPredecessorApprovals, ownerChannel, ownerApprovals, ownerPilotApprovalId, ownerApproval } from "./managed-owner-pilot-contract.mjs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync } from "node:fs";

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
export function fileIdentity(stat) {
  if (!stat?.isFile() || stat.ino <= 0n || stat.birthtimeNs <= 0n) return undefined;
  return createHash("sha256").update([stat.dev, stat.ino, stat.birthtimeNs].join("/")).digest("hex");
}
export class ConversationStore {
  #db;
  #file;
  #ledgerFileId;
  get ledgerFileId() { return this.#ledgerFileId; }
  // readOnly: a reader over an existing ledger — never creates the file, never
  // writes a byte (no schema creation, no migration); the residual reader and
  // the identity audit open this way.
  constructor(file, { groupRouting = false, claudeRouting = false, readOnly = false } = {}) {
    if (readOnly && (file === ":memory:" || !existsSync(file)))
      throw new Error("Readable ledger required");
    let prior;
    if (file !== ":memory:") {
      try {
        prior = lstatSync(file, { bigint: true });
        if (prior.isSymbolicLink())
          throw new Error("Symlink database refused");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    this.#db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
    let transactionStarted = false;
    try {
      this.#db.exec("PRAGMA busy_timeout=5000;");
      if (file !== ":memory:") {
        if (!readOnly) chmodSync(file, 0o600);
        this.#file = file;
        const current = fileIdentity(lstatSync(file, { bigint: true }));
        if (!prior || fileIdentity(prior) === current) this.#ledgerFileId = current;
      }
      const versionQuery = this.#db.prepare("PRAGMA user_version");
      const readVersion = () => {
        const { user_version } = versionQuery.get();
        if (![0, 1, 2, 3, 4, 5, 6].includes(user_version))
          throw new Error("Unsupported conversation schema version");
        return user_version;
      };
      readVersion();
      if (readOnly) return;
      this.#db.exec("PRAGMA foreign_keys=ON;");
      this.#db.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      // Another opener can finish a migration before this writer acquires the lock.
      const version = readVersion();
      this.#db.exec(`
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
    `);
      // The private pilot migration preflight expects its exact schema. Add
      // group selection receipts only when constructing the dedicated ledger.
      if (groupRouting) this.#db.exec(`
        CREATE TABLE IF NOT EXISTS group_route_selections (
          project TEXT NOT NULL, channel TEXT NOT NULL, source_key TEXT NOT NULL,
          reason TEXT NOT NULL, PRIMARY KEY(project,channel,source_key),
          FOREIGN KEY(project,channel) REFERENCES channels(project,id));
        CREATE TABLE IF NOT EXISTS group_route_channels (
          project TEXT NOT NULL, channel TEXT NOT NULL, tenant_key TEXT NOT NULL,
          chat_id TEXT NOT NULL, PRIMARY KEY(project,channel), UNIQUE(tenant_key,chat_id),
          FOREIGN KEY(project,channel) REFERENCES channels(project,id));
        CREATE TABLE IF NOT EXISTS group_route_endpoints (
          project TEXT NOT NULL, channel TEXT NOT NULL, endpoint_id TEXT NOT NULL,
          PRIMARY KEY(project,channel,endpoint_id),
          FOREIGN KEY(project,channel) REFERENCES group_route_channels(project,channel));
        CREATE TABLE IF NOT EXISTS group_route_observations (
          tenant_key TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
          endpoint_id TEXT NOT NULL, event_id TEXT NOT NULL, actor_id TEXT NOT NULL,
          PRIMARY KEY(tenant_key,chat_id,message_id,endpoint_id),
          FOREIGN KEY(tenant_key,chat_id) REFERENCES group_route_channels(tenant_key,chat_id));
        CREATE TABLE IF NOT EXISTS group_route_approvals (
          id TEXT PRIMARY KEY, project TEXT NOT NULL, channel TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('approved','revoked')),
          FOREIGN KEY(project,channel) REFERENCES channels(project,id));
        CREATE TABLE IF NOT EXISTS group_route_account_receipts (
          approval TEXT NOT NULL REFERENCES group_route_approvals(id),
          launch TEXT NOT NULL UNIQUE REFERENCES managed_launches(id),
          enrollment TEXT NOT NULL UNIQUE REFERENCES managed_enrollments(id),
          PRIMARY KEY(approval,enrollment));
      `);
      // The Claude private-chat route records each claimed source before
      // admission, so a retired audience never lets an old source fall back.
      if (claudeRouting) {
        this.#db.exec(`
        CREATE TABLE IF NOT EXISTS claude_dm_sources (
          project TEXT NOT NULL, channel TEXT NOT NULL, message_id TEXT NOT NULL,
          event_id TEXT NOT NULL, actor_id TEXT NOT NULL, claimed_at INTEGER NOT NULL,
          PRIMARY KEY(project,message_id),
          FOREIGN KEY(project,channel) REFERENCES channels(project,id));
        CREATE TABLE IF NOT EXISTS claude_fenced_sources (
          project TEXT NOT NULL, channel TEXT NOT NULL, message_id TEXT NOT NULL,
          event_id TEXT NOT NULL, reason TEXT NOT NULL, fenced_at INTEGER NOT NULL,
          PRIMARY KEY(project,message_id));
        CREATE TABLE IF NOT EXISTS claude_withdrawn_turns (
          project TEXT NOT NULL, turn_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('interrupted','unsent')),
          source_key TEXT, settled_at INTEGER NOT NULL,
          PRIMARY KEY(project,turn_id));
      `);
        // The pending event a claim carries: the canonical source itself, so
        // the turn a transport received but never started can be served by
        // the next one. Nullable by design — claims predate the column and
        // over-cap payloads claim without one — so no version moves and a
        // reader that ignores it reads the same ledger.
        if (
          !this.#db
            .prepare(
              "SELECT 1 FROM pragma_table_info('claude_dm_sources') WHERE name='pending_event'",
            )
            .get()
        )
          this.#db.exec("ALTER TABLE claude_dm_sources ADD COLUMN pending_event TEXT");
      }
      migrateOwnedLedger(this.#db);
      migrateManagedExecutor(this.#db);
      migrateManagedOutbound(this.#db, version);
      migrateRestrictedLogins(this.#db, version);
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        if (transactionStarted) this.#db.exec("ROLLBACK");
      } finally {
        this.close();
      }
      throw error;
    }
  }
  // The physical identity of the ledger this store opened, checked against the
  // path now: a replaced, removed or non-file path is not this store's ledger.
  assertLedgerFile() {
    if (
      !this.#ledgerFileId ||
      fileIdentity(lstatSync(this.#file, { bigint: true })) !== this.#ledgerFileId
    )
      throw new Error("Original Context ledger changed");
    return this.#ledgerFileId;
  }
  // Only the trusted service controller holds this handle; read services expose
  // read/message explicitly and must not forward arbitrary method names here.
  ownedSessions(identity) {
    return new OwnedSessionLedger(this.#db, identity);
  }
  managedExecutorState(identity) {
    return new ManagedExecutorStore(this.#db, identity, {
      append: (scope, input) => this.#append(scope, input, true),
      conversation: (scope) => this.conversation(scope),
      assertPhysicalLedger: () => {
        this.assertLedgerFile();
      },
    });
  }
  // Original worker connection, one read snapshot. No opening or migrating a
  // supplied file, creating a conversation, or deriving a remaining allowance.
  inspectOwnerSuccessorPredecessor({ ledgerFileId, projectId }, independent = false) {
    if (
      !ledgerFileId ||
      this.#ledgerFileId !== ledgerFileId ||
      fileIdentity(lstatSync(this.#file, { bigint: true })) !== ledgerFileId
    )
      throw new Error("Original ledger unavailable");
    this.#db.exec("BEGIN");
    try {
      const enrolled = this.#db.prepare("SELECT approval FROM managed_enrollments").all()
        .map(row=>row.approval).filter(ownerApproval);
      const nextApproval = independent
        ? (enrolled.includes(independentApproval) ? independentLoginRenewal : independentApproval)
        : ownerApprovals[enrolled.length];
      if (!nextApproval) throw Error("Owner enrollment budget exhausted");
      const expected = ownerPredecessorApprovals(nextApproval);
      if (expected.length !== enrolled.length || !expected.every(id=>enrolled.includes(id)))
        throw Error("Incomplete owner enrollment history");
      return {...inspectPredecessor(this.#db, projectId, nextApproval), nextApproval};
    } finally {
      this.#db.exec("ROLLBACK");
    }
  }
  // Retired owner-pilot tail close: one read-only snapshot of the whole
  // six-row chain's physical evidence, only under the caller's ledger identity.
  inspectRetiredOwnerPilot({ ledgerFileId, projectId }) {
    if (
      !ledgerFileId ||
      this.#ledgerFileId !== ledgerFileId ||
      fileIdentity(lstatSync(this.#file, { bigint: true })) !== ledgerFileId
    )
      throw new Error("Original ledger unavailable");
    this.#db.exec("BEGIN");
    try {
      return inspectRetiredTail(this.#db, projectId);
    } finally {
      this.#db.exec("ROLLBACK");
    }
  }
  inspectOwnerSuccessorLedger({ ledgerFileId, projectId, operationId }) {
    if (
      !ledgerFileId ||
      this.#ledgerFileId !== ledgerFileId ||
      fileIdentity(lstatSync(this.#file, { bigint: true })) !== ledgerFileId
    )
      return { status: "unknown" };
    this.#db.exec("BEGIN");
    try {
      if (
        !this.#db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_owner_successor_operations'",
          )
          .get()
      )
        return { status: "unknown" };
      const link = this.#db.prepare(`SELECT o.*,e.approval,d.source_key FROM managed_owner_successor_operations o
        JOIN managed_dispatches d ON d.id=o.successor JOIN managed_enrollments e ON e.id=d.enrollment
        JOIN conversations c ON c.id=e.conversation
        JOIN messages m ON m.id=d.message AND m.conversation=c.id AND m.source_key=d.source_key
        JOIN tasks t ON t.id=d.task AND t.message=m.id WHERE o.operation=? AND o.original_approval=? AND c.project=?`)
        .get(operationId, ownerPilotApprovalId, projectId);
      if (!link || link.owner_source !== link.source_key) return {status:"unknown"};
      const prior = inspectPredecessor(this.#db,projectId,link.approval,{observing:true});
      if (link.predecessor !== prior.dispatchId || link.evidence !== prior.predecessor) return {status:"unknown"};
      const next = this.#observedEnrollment(link.approval, {projectId,channelId:ownerChannel(link.approval),agentId:"owner"});
      if (next.status !== "observed") return next;
      const startupFailure = isIndependentApproval(link.approval) &&
        next.loginIntents === 1 && next.submissions === 0
        ? inspectIndependentStartupFailure(this.#db, link.successor, link.approval)
        : undefined;
      return {
        ...next, operationId,
        ...(isIndependentApproval(link.approval) && {independentTrial: true}),
        ...(startupFailure && {startupFailure}),
        loginIntents: next.loginIntents + (isIndependentApproval(link.approval)
          ? prior.history.filter(row => row.approvalId === independentApproval && row.loginLaunchId).length
          : prior.history.length-1),
        ...(prior.previousOperation && {previousOperationId:prior.previousOperation,
          originalDispatchId:prior.originalDispatchId,originalSourceKey:prior.originalSourceKey}),
        predecessorDispatchId:prior.dispatchId, predecessorSourceKey:prior.sourceKey,
        predecessorEvidence:link.evidence,
        firstDispatchId:link.successor, firstSourceKey:link.owner_source, history:prior.history,
      };
    } catch {
      return {status:"unknown"};
    } finally {
      this.#db.exec("ROLLBACK");
    }
  }
  inspectOwnerPilotLedger(args) {
    shape(args, ["ledgerFileId", "scope"]);
    shape(args.scope, ["projectId", "channelId", "agentId"]);
    if (!this.#ledgerFileId || args.ledgerFileId !== this.#ledgerFileId ||
        fileIdentity(lstatSync(this.#file, { bigint: true })) !== this.#ledgerFileId)
      return { status: "unknown" };
    return this.#observedEnrollment(ownerPilotApprovalId,args.scope);
  }
  #observedEnrollment(approvalId,{ projectId, channelId, agentId }) {
    const row = this.#db.prepare(`
      SELECT l.enrollment IS NOT NULL AS chargedLogin, l.launch,
             count(t.submission_id) AS submissions,
             count(d.id) AS associated,
             count(a.receipt) AS accepted, count(r.receipt) AS terminal,
             json_group_array(json_object('sourceKey', d.source_key, 'dispatchId', d.id,
               'receiptId', y.receipt_id, 'externalMessageId', y.external_message_id)
               ORDER BY t.input_seq) FILTER (WHERE d.id IS NOT NULL) AS inputs
      FROM managed_enrollments e
      JOIN conversations c ON c.id=e.conversation
      LEFT JOIN managed_restricted_logins l ON l.enrollment=e.id
      LEFT JOIN owned_sessions s ON s.conversation=c.id
      LEFT JOIN managed_turns t ON t.session=s.id AND t.submission_id IS NOT NULL
      LEFT JOIN managed_dispatches d ON d.task=t.task AND d.message=t.message
        AND d.session=s.id AND d.enrollment=e.id AND d.launch=l.launch
      LEFT JOIN managed_receipts a ON a.session=s.id AND a.turn_id=t.id
        AND a.receipt=t.accept_receipt AND a.kind='accepted'
      LEFT JOIN managed_receipts r ON r.session=s.id AND r.turn_id=t.id
        AND r.receipt=t.terminal_receipt AND r.kind=t.status
      LEFT JOIN managed_outbox o ON o.turn_id=t.id AND o.conversation=c.id
      LEFT JOIN managed_deliveries y ON y.outbox_id=o.id AND y.dispatch=d.id AND y.state='sent'
      WHERE e.approval=? AND c.project=? AND c.channel=? AND c.agent=?
      GROUP BY e.id
    `).get(approvalId, identifier(projectId),
      identifier(channelId), identifier(agentId));
    if (fileIdentity(lstatSync(this.#file, { bigint: true })) !== this.#ledgerFileId ||
        !row || row.submissions > 2 || row.associated !== row.submissions ||
        (row.chargedLogin && row.launch === null))
      return { status: "unknown" };
    return { status: "observed", loginIntents: row.chargedLogin, submissions: row.submissions,
      acceptedReceipts: row.accepted, terminalReceipts: row.terminal, inputs: JSON.parse(row.inputs) };
  }
  managedOutboundState(identity) {
    return new ManagedOutboundStore(this.#db, identity);
  }
  groupApproval({ approvalId }) {
    return this.#db.prepare("SELECT status FROM group_route_approvals WHERE id=?")
      .get(id(approvalId))?.status ?? "proposed";
  }
  approveGroup({ approvalId, projectId, channelId }) {
    this.#db.prepare(
      "INSERT INTO group_route_approvals VALUES(?,?,?,'approved')",
    ).run(id(approvalId), id(projectId), id(channelId));
  }
  revokeGroup({ approvalId, projectId, channelId }) {
    this.#db.prepare(`INSERT INTO group_route_approvals VALUES(?,?,?,'revoked')
      ON CONFLICT(id) DO UPDATE SET status='revoked'`)
      .run(id(approvalId), id(projectId), id(channelId));
  }
  groupLoginUsed({ agentApprovalId }) {
    return Boolean(this.#db.prepare(`SELECT 1 FROM managed_restricted_logins l
      JOIN managed_enrollments e ON l.enrollment=e.id WHERE e.approval=?`)
      .get(id(agentApprovalId)));
  }
  recordGroupAccount({ approvalId, agentApprovalId, launchId }) {
    // Only a current group consent and the exact pre-write login reservation
    // can acquire a durable account receipt before the child starts a thread.
    const change = this.#db.prepare(`INSERT INTO group_route_account_receipts
      SELECT a.id,l.launch,l.enrollment FROM group_route_approvals a
      JOIN managed_restricted_logins l ON l.launch=?
      JOIN managed_enrollments e ON e.id=l.enrollment
      JOIN conversations c ON c.id=e.conversation AND c.project=a.project AND c.channel=a.channel
      WHERE a.id=? AND a.status='approved' AND e.approval=?`)
      .run(id(launchId), id(approvalId), id(agentApprovalId)).changes;
    if (change !== 1) throw new Error("Group account receipt unavailable");
  }
  hasGroupRoute({ projectId, channelId, sourceKey }) {
    const bindings = [id(projectId), id(channelId), id(sourceKey)];
    return Boolean(this.#db.prepare(
      `SELECT 1 FROM messages WHERE project=? AND channel=? AND source_key=?
       UNION ALL
       SELECT 1 FROM group_route_selections WHERE project=? AND channel=? AND source_key=? LIMIT 1`,
    ).get(...bindings, ...bindings));
  }
  recordGroupSelection({ projectId, channelId, sourceKey, reason }) {
    return this.#db.prepare(
      `INSERT OR IGNORE INTO group_route_selections(project,channel,source_key,reason)
       VALUES(?,?,?,?)`,
    ).run(id(projectId), id(channelId), id(sourceKey), id(reason)).changes === 1;
  }
  // Durable claim of one private-chat source by the Claude route. The first
  // claim wins; a later delivery of the same message is a duplicate forever.
  // `pendingEvent` is the serialized canonical source the turn will need if
  // the receiving transport dies before the turn starts — written in this
  // same row, this same write, or not at all.
  claimClaudeSource({ projectId, channelId, messageId, eventId, actorId, claimedAt, pendingEvent = null }) {
    if (!Number.isSafeInteger(claimedAt) || claimedAt < 0) throw new TypeError("Invalid claim time");
    if (pendingEvent !== null && typeof pendingEvent !== "string")
      throw new TypeError("Invalid pending event");
    return this.#db.prepare(
      `INSERT OR IGNORE INTO claude_dm_sources(project,channel,message_id,event_id,actor_id,claimed_at,pending_event)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(
      id(projectId), id(channelId), id(messageId), id(eventId), id(actorId), claimedAt, pendingEvent,
    ).changes === 1;
  }
  hasClaudeSource(projectId, messageId) {
    return Boolean(this.#db.prepare(
      "SELECT 1 FROM claude_dm_sources WHERE project=? AND message_id=?",
    ).get(id(projectId), id(messageId)));
  }
  // Durable record of a source the route kept out without executing it (a
  // sealed or pre-handover source): correlatable later, never a turn.
  fenceClaudeSource({ projectId, channelId, messageId, eventId, reason, fencedAt }) {
    if (!Number.isSafeInteger(fencedAt) || fencedAt < 0) throw new TypeError("Invalid fence time");
    return this.#db.prepare(
      `INSERT OR IGNORE INTO claude_fenced_sources(project,channel,message_id,event_id,reason,fenced_at)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      id(projectId), id(channelId), id(messageId), id(eventId), id(reason), fencedAt,
    ).changes === 1;
  }
  claudeFencedSources(projectId) {
    return this.#db.prepare(
      "SELECT message_id, event_id, reason, fenced_at FROM claude_fenced_sources WHERE project=? ORDER BY fenced_at, message_id",
    ).all(id(projectId));
  }
  // Sources recorded as unserved by a terminated transport and not claimed
  // since: what the route still owes a healthy transport's redelivery.
  claudeUnservedSources(projectId) {
    return this.#db.prepare(
      `SELECT f.message_id, f.event_id, f.fenced_at FROM claude_fenced_sources f
       WHERE f.project=? AND f.reason='transport_terminated'
         AND NOT EXISTS (SELECT 1 FROM claude_dm_sources s
                         WHERE s.project=f.project AND s.message_id=f.message_id)
       ORDER BY f.fenced_at, f.message_id`,
    ).all(id(projectId));
  }
  // Sources the route claimed that provably never started: no dispatch row
  // was ever written for them, or their dispatch was refused before any
  // launch or session existed (launch and session null, a refusal code) and
  // no turn was ever created. No model request was made for such a source,
  // so no reply exists and none can be pending — the ledger's positive
  // proof, never a conclusion from a missing row alone. A dispatch with a
  // launch is not listed: a launch may have run.
  claudeClaimedNeverStarted(projectId) {
    return this.#db
      .prepare(
        `SELECT s.message_id, s.event_id, s.actor_id, s.channel, s.claimed_at, s.pending_event, d.code
         FROM claude_dm_sources s
         LEFT JOIN managed_dispatches d
           ON d.source_key=s.message_id
          AND d.enrollment IN (SELECT e.id FROM managed_enrollments e
                               JOIN conversations c ON c.id=e.conversation
                               WHERE c.project=s.project)
         WHERE s.project=?
           AND NOT EXISTS (SELECT 1 FROM claude_fenced_sources f
                           WHERE f.project=s.project AND f.message_id=s.message_id)
           AND (
             d.id IS NULL
             OR (d.launch IS NULL AND d.session IS NULL AND d.code IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM managed_turns t WHERE t.task=d.task))
           )
         ORDER BY s.claimed_at, s.message_id`,
      )
      .all(id(projectId));
  }
  // Sources marked as never started at a withdrawal: the unserved record of
  // a claim that provably never ran — deduped still, never replayed.
  claudeWithdrawnBeforeTurn(projectId) {
    return this.#db.prepare(
      "SELECT message_id, event_id, reason, fenced_at FROM claude_fenced_sources WHERE project=? AND reason='withdrawn_before_turn' ORDER BY fenced_at, message_id",
    ).all(id(projectId));
  }
  // Projects holding at least one durable Claude claim in this ledger.
  claudeSourceProjects() {
    return this.#db
      .prepare("SELECT DISTINCT project FROM claude_dm_sources")
      .all()
      .map((row) => row.project);
  }
  // Launches of the project's conversations that are not stopped (active or
  // orphaned): what a withdrawal that has no composed route to drain must find
  // empty before the record changes.
  claudeLaunchesNotStopped(projectId) {
    return this.#db.prepare(
      `SELECT l.id, l.state FROM managed_launches l
       JOIN managed_enrollments e ON e.id = l.enrollment
       JOIN conversations c ON c.id = e.conversation
       WHERE c.project = ? AND l.state != 'stopped'
       ORDER BY l.id`,
    ).all(id(projectId));
  }
  // Turns of the project's conversations with the writer flag the ledger
  // keeps for each: what a withdrawal reads before and after the sessions
  // stop (a turn still holding its writer is not settled).
  claudeTurns(projectId) {
    return this.#db
      .prepare(
        `SELECT t.id, t.status, t.writer_held, d.source_key FROM managed_turns t
         JOIN owned_sessions s ON s.id = t.session
         JOIN conversations c ON c.id = s.conversation
         LEFT JOIN managed_dispatches d ON d.task = t.task AND d.message = t.message
         WHERE c.project = ? ORDER BY t.id`,
      )
      .all(id(projectId))
      .map((r) => ({
        id: r.id,
        status: r.status,
        writerHeld: r.writer_held === 1,
        sourceKey: r.source_key ?? null,
      }));
  }
  // Completed replies of the project's conversations by their delivery's own
  // durable state. An attempt exists from the moment the state left pending
  // (the attempt is written in that very transition), so "pending with no
  // attempt" is the ledger's positive proof that no send was ever tried —
  // never a conclusion drawn from a missing row.
  claudeReplyDeliveries(projectId) {
    return this.#db
      .prepare(
        `SELECT y.outbox_id, o.turn_id, d.source_key, y.state, y.attempt_id, y.blocked_code
         FROM managed_deliveries y
         JOIN managed_outbox o ON o.id = y.outbox_id
         JOIN managed_turns t ON t.id = o.turn_id
         JOIN owned_sessions s ON s.id = t.session
         JOIN conversations c ON c.id = s.conversation
         LEFT JOIN managed_dispatches d ON d.task = t.task AND d.message = t.message
         WHERE c.project = ? ORDER BY y.outbox_id`,
      )
      .all(id(projectId))
      .map((r) => ({
        outboxId: r.outbox_id,
        turnId: r.turn_id,
        sourceKey: r.source_key ?? null,
        state: r.state,
        attemptId: r.attempt_id ?? null,
        blockedCode: r.blocked_code ?? null,
      }));
  }
  // Turns a withdrawal settled as never answered: never completed (interrupted
  // or cut off by the stop, or ended before it), or completed with a reply it
  // provably never tried to send. One row per turn, whoever settles it again
  // later reads it as settled.
  claudeWithdrawnTurns(projectId) {
    return this.#db
      .prepare(
        "SELECT turn_id, kind, source_key, settled_at FROM claude_withdrawn_turns WHERE project=? ORDER BY settled_at, turn_id",
      )
      .all(id(projectId))
      .map((r) => ({
        turnId: r.turn_id,
        kind: r.kind,
        sourceKey: r.source_key ?? null,
        settledAt: r.settled_at,
      }));
  }
  // Turns a stop cut off that no withdrawal has settled yet: not completed,
  // their dispatch ran on a launch the stop marked stopped, their writer
  // released, and no claude_withdrawn_turns row accounts them. A turn still
  // in flight runs on an active launch and is never listed; the route's own
  // timeout does not stop the launch either — it blocks the dispatch and
  // marks the turn uncertain while the launch stays active — so a timed-out
  // turn is listed only once a later dispatch refusal's cleanup, the route's
  // close, or a withdrawal's stop marks its launch stopped. A later
  // withdrawal's settlement reads the same turns and moves them to
  // abandoned.
  claudeInterruptedTurns(projectId) {
    return this.#db
      .prepare(
        `SELECT t.id, d.source_key FROM managed_turns t
         JOIN owned_sessions s ON s.id = t.session
         JOIN conversations c ON c.id = s.conversation
         LEFT JOIN managed_dispatches d ON d.task = t.task AND d.message = t.message
         JOIN managed_launches l ON l.id = d.launch AND l.state = 'stopped'
         WHERE c.project = ? AND t.status != 'completed' AND t.writer_held = 0
           AND NOT EXISTS (SELECT 1 FROM claude_withdrawn_turns w
                           WHERE w.project = c.project AND w.turn_id = t.id)
         ORDER BY t.id`,
      )
      .all(id(projectId))
      .map((r) => ({ id: r.id, sourceKey: r.source_key ?? null }));
  }
  settleClaudeWithdrawnTurns(projectId, turns, settledAt) {
    if (!Number.isSafeInteger(settledAt) || settledAt < 0)
      throw new TypeError("Invalid settlement time");
    return this.#transaction(() => {
      for (const turn of turns)
        this.#db
          .prepare(
            `INSERT OR IGNORE INTO claude_withdrawn_turns(project,turn_id,kind,source_key,settled_at)
             VALUES(?,?,?,?,?)`,
          )
          .run(
            id(projectId),
            id(turn.turnId),
            turn.kind,
            turn.sourceKey === null ? null : id(turn.sourceKey),
            settledAt,
          );
    });
  }
  bindGroupTenant({ projectId, channelId, chatId, tenantKey, endpointIds }) {
    const scope = [id(projectId), id(channelId)];
    this.#transaction(() => {
      this.#db.prepare(
        `INSERT INTO group_route_channels(project,channel,tenant_key,chat_id)
         VALUES(?,?,?,?) ON CONFLICT(project,channel) DO NOTHING`,
      ).run(...scope, id(tenantKey), id(chatId));
      const row = this.#db.prepare(
        `SELECT tenant_key,chat_id FROM group_route_channels WHERE project=? AND channel=?`,
      ).get(...scope);
      if (row.tenant_key !== tenantKey || row.chat_id !== chatId)
        throw new Error("Group tenant binding conflict");
      for (const endpointId of endpointIds)
        this.#db.prepare(
          `INSERT OR IGNORE INTO group_route_endpoints(project,channel,endpoint_id)
           VALUES(?,?,?)`,
        ).run(...scope, id(endpointId));
    });
  }
  recordGroupObservation({ tenantKey, chatId, messageId, endpointId, eventId, actorId }) {
    this.#db.prepare(
      `INSERT OR IGNORE INTO group_route_observations
       (tenant_key,chat_id,message_id,endpoint_id,event_id,actor_id) VALUES(?,?,?,?,?,?)`,
    ).run(...[tenantKey, chatId, messageId, endpointId, eventId, actorId].map(id));
  }
  groupReplySources({ projectId, channelId, externalChatId, endpointId, tenantKey, messageId }) {
    // A receipt must match its original send target. B observes that same
    // receipt from any authorized endpoint of the bound tenant and chat.
    const base = `SELECT c.project AS projectId,c.channel AS channelId,c.agent AS agentId,
           json_extract(st.target_json,'$.externalChatId') AS externalChatId,
           json_extract(st.target_json,'$.chatType') AS chatType
       FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id
       JOIN managed_send_targets st ON st.dispatch=y.dispatch
       JOIN conversations c ON c.id=o.conversation
       WHERE y.external_message_id=? AND y.state='sent'
         AND y.target_digest=st.target_digest
         AND y.endpoint_id=json_extract(st.target_json,'$.endpointId')
         AND y.endpoint_id=json_extract(st.target_json,'$.appId')
         AND c.id=json_extract(st.target_json,'$.conversationId')
         AND c.agent=json_extract(st.target_json,'$.agentId')`;
    const results = (tenantKey === undefined
      ? this.#db.prepare(base + ` AND y.endpoint_id=?`).all(id(messageId), id(endpointId))
      : this.#db.prepare(base + `
        AND c.project=? AND c.channel=?
        AND json_extract(st.target_json,'$.externalChatId')=?
        AND json_extract(st.target_json,'$.chatType')='group'
        AND EXISTS (
          SELECT 1 FROM group_route_channels g
          JOIN group_route_endpoints e USING(project,channel)
          WHERE g.project=c.project AND g.channel=c.channel
            AND g.tenant_key=? AND g.chat_id=?
            AND e.endpoint_id=y.endpoint_id
        )`).all(id(messageId), id(projectId), id(channelId), id(externalChatId), id(tenantKey), id(externalChatId))
    ).map((row) => ({ ...row, messageId, authorType: "agent" }));
    const knownUser = this.hasGroupRoute({ projectId, channelId, sourceKey: messageId });
    if (knownUser)
      results.push({ projectId, channelId, externalChatId, messageId, chatType: "group", authorType: "user" });
    return results;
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
  append(scope, input) {
    return this.#transaction(() => this.#append(scope, input));
  }
  #append(scope, { sourceKey, targetAgentId, actorId, body }, managed = false) {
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
    if (!managed)
      assertManagedGenericAdmissionAllowed(this.#db, {
        projectId: s.project,
        channelId: s.channel,
        agentId: s.agent,
      });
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

// Internal implementation stays in this copied service module: no new build dependency.
function identifier(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    !value.isWellFormed() ||
    Buffer.byteLength(value) > 512
  )
    throw new TypeError("Invalid identifier");
  return value;
}
function shape(value, fields) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((k) => !fields.includes(k))
  )
    throw new TypeError("Unsupported argument field");
  return value;
}
function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError("Invalid version or epoch");
  return value;
}
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Called inside ConversationStore's constructor transaction. v1 inbox/tasks stay
// intact; a failed DDL or version write rolls back the entire migration.
function migrateOwnedLedger(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS owned_sessions (
      id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id),
      provider TEXT NOT NULL, provider_session TEXT NOT NULL,
      capability_version TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),
      contract_version TEXT NOT NULL, runtime_owner TEXT NOT NULL,
      ownership_epoch INTEGER NOT NULL CHECK(ownership_epoch>0),
      creation_receipt TEXT NOT NULL,
      origin TEXT NOT NULL CHECK(origin='new-owned'), access_mode TEXT NOT NULL CHECK(access_mode='read-only'),
      channel_kind TEXT NOT NULL CHECK(channel_kind IN ('private','group')),
      state TEXT NOT NULL CHECK(state IN ('active','released')),
      contract_receipt TEXT, stop_receipt TEXT,
      prepared_cursor INTEGER NOT NULL DEFAULT 0, accepted_cursor INTEGER NOT NULL DEFAULT 0,
      UNIQUE(provider_session), UNIQUE(provider,creation_receipt), UNIQUE(conversation,generation));
    CREATE UNIQUE INDEX IF NOT EXISTS one_owned_session ON owned_sessions(conversation) WHERE state='active';
    CREATE TABLE IF NOT EXISTS managed_turns (
      id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id),
      session TEXT NOT NULL REFERENCES owned_sessions(id), generation INTEGER NOT NULL,
      ownership_epoch INTEGER NOT NULL, task TEXT UNIQUE NOT NULL REFERENCES tasks(id),
      message TEXT NOT NULL REFERENCES messages(id), input_json TEXT NOT NULL,
      input_seq INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN
        ('prepared','submitting','accepted','completed','failed','interrupted','uncertain')),
      writer_held INTEGER NOT NULL CHECK(writer_held IN (0,1)),
      submission_id TEXT, provider_turn TEXT, accept_receipt TEXT, terminal_receipt TEXT, uncertain_reason TEXT,
      UNIQUE(session,provider_turn), UNIQUE(session,submission_id));
    CREATE UNIQUE INDEX IF NOT EXISTS one_turn_writer ON managed_turns(conversation) WHERE writer_held=1;
    CREATE TABLE IF NOT EXISTS managed_receipts (
      session TEXT NOT NULL REFERENCES owned_sessions(id), receipt TEXT NOT NULL,
      turn_id TEXT NOT NULL, kind TEXT NOT NULL, payload_hash TEXT NOT NULL,
      PRIMARY KEY(session,receipt));
    CREATE TABLE IF NOT EXISTS managed_results (
      turn_id TEXT PRIMARY KEY REFERENCES managed_turns(id), text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      logical_key TEXT UNIQUE NOT NULL, turn_id TEXT UNIQUE NOT NULL REFERENCES managed_results(turn_id),
      conversation TEXT NOT NULL REFERENCES conversations(id), target_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status='pending'));
    PRAGMA user_version=2;
  `);
}

class OwnedSessionLedger {
  #db;
  #owner;
  constructor(db, identity) {
    shape(identity, ["runtimeOwner"]);
    this.#db = db;
    this.#owner = identifier(identity.runtimeOwner);
  }
  #transaction(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  #scope(scope, create = false) {
    shape(scope, ["projectId", "channelId", "agentId"]);
    const project = identifier(scope.projectId),
      channel = identifier(scope.channelId),
      agent = identifier(scope.agentId);
    const channelRow = this.#db
      .prepare(
        `SELECT c.kind FROM channels c JOIN agents a ON a.project=c.project
      WHERE c.project=? AND c.id=? AND a.id=?`,
      )
      .get(project, channel, agent);
    if (!channelRow) throw new Error("Invalid conversation scope");
    if (create)
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO conversations(id,project,channel,agent) VALUES(?,?,?,?)",
        )
        .run(randomUUID(), project, channel, agent);
    const row = this.#db
      .prepare(
        "SELECT * FROM conversations WHERE project=? AND channel=? AND agent=?",
      )
      .get(project, channel, agent);
    if (!row) throw new Error("Conversation outside scope");
    return { ...row, kind: channelRow.kind };
  }
  #session(scope, proof, { released = false } = {}) {
    shape(proof, ["sessionId", "generation", "ownershipEpoch"]);
    const conversation = this.#scope(scope);
    const row = this.#db
      .prepare("SELECT * FROM owned_sessions WHERE id=?")
      .get(identifier(proof.sessionId));
    if (!row || row.conversation !== conversation.id)
      throw new Error("Session outside conversation scope");
    if (
      row.runtime_owner !== this.#owner ||
      row.ownership_epoch !== positive(proof.ownershipEpoch)
    )
      throw new Error("Session owner/epoch conflict");
    if (row.generation !== positive(proof.generation))
      throw new Error("Session generation conflict");
    if (!released && row.state !== "active")
      throw new Error("Session released; no resume or late acknowledgement");
    return row;
  }
  #sessionView(row) {
    return {
      id: row.id,
      conversationId: row.conversation,
      provider: row.provider,
      providerSessionId: row.provider_session,
      capabilityVersion: row.capability_version,
      generation: row.generation,
      contractVersion: row.contract_version,
      runtimeOwner: row.runtime_owner,
      ownershipEpoch: row.ownership_epoch,
      creationReceiptId: row.creation_receipt,
      origin: row.origin,
      accessMode: row.access_mode,
      channelKind: row.channel_kind,
      state: row.state,
      contractConfirmed: row.contract_receipt !== null,
      contractReceiptId: row.contract_receipt,
      stopReceiptId: row.stop_receipt,
      preparedCursor: row.prepared_cursor,
      acceptedCursor: row.accepted_cursor,
    };
  }
  #turn(session, turnId, mutation = true) {
    const row = this.#db
      .prepare("SELECT * FROM managed_turns WHERE id=?")
      .get(identifier(turnId));
    if (
      !row ||
      row.session !== session.id ||
      row.conversation !== session.conversation ||
      row.generation !== session.generation
    )
      throw new Error("Turn outside session generation scope");
    if (mutation && row.ownership_epoch !== session.ownership_epoch)
      throw new Error("Turn owner epoch conflict");
    return row;
  }
  #turnView(row) {
    return {
      id: row.id,
      conversationId: row.conversation,
      sessionId: row.session,
      generation: row.generation,
      ownershipEpoch: row.ownership_epoch,
      taskId: row.task,
      messageId: row.message,
      input: JSON.parse(row.input_json),
      status: row.status,
      writerHeld: row.writer_held === 1,
      submissionId: row.submission_id,
      providerTurnId: row.provider_turn,
      acceptReceiptId: row.accept_receipt,
      terminalReceiptId: row.terminal_receipt,
      uncertainReason: row.uncertain_reason,
    };
  }
  #taskState(turn, expected, status) {
    const placeholders = expected.map(() => "?").join(",");
    const changed = this.#db
      .prepare(
        `UPDATE tasks SET status=? WHERE id=? AND message=? AND status IN (${placeholders})`,
      )
      .run(status, turn.task, turn.message, ...expected);
    if (changed.changes !== 1)
      throw new Error("Task projection/source conflict");
  }
  #receipt(session, receiptId, turnId, kind, payload) {
    const receipt = identifier(receiptId),
      payloadHash = hash(payload);
    const old = this.#db
      .prepare("SELECT * FROM managed_receipts WHERE session=? AND receipt=?")
      .get(session.id, receipt);
    if (old) {
      if (
        old.turn_id !== turnId ||
        old.kind !== kind ||
        old.payload_hash !== payloadHash
      )
        throw new Error("Provider receipt conflict");
      return true;
    }
    this.#db
      .prepare("INSERT INTO managed_receipts VALUES(?,?,?,?,?)")
      .run(session.id, receipt, turnId, kind, payloadHash);
    return false;
  }
  createSession(scope, input) {
    shape(input, [
      "provider",
      "providerSessionId",
      "capabilityVersion",
      "contractVersion",
      "creationReceiptId",
      "origin",
      "accessMode",
    ]);
    if (input.origin !== "new-owned" || input.accessMode !== "read-only")
      throw new TypeError(
        "Only new-owned read-only origin is supported; no legacy adoption",
      );
    for (const k of [
      "provider",
      "providerSessionId",
      "capabilityVersion",
      "contractVersion",
      "creationReceiptId",
    ])
      identifier(input[k]);
    return this.#transaction(() => {
      const c = this.#scope(scope, true);
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM owned_sessions WHERE conversation=? AND state='active'",
          )
          .get(c.id)
      )
        throw new Error("Conversation already has an active owned session");
      const generation = this.#db
        .prepare(
          "SELECT coalesce(max(generation),0)+1 n FROM owned_sessions WHERE conversation=?",
        )
        .get(c.id).n;
      const sessionId = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO owned_sessions(id,conversation,provider,provider_session,capability_version,generation,
        contract_version,runtime_owner,ownership_epoch,creation_receipt,origin,access_mode,channel_kind,state)
        VALUES(?,?,?,?,?,?,?,?,1,?,'new-owned','read-only',?,'active')`,
        )
        .run(
          sessionId,
          c.id,
          input.provider,
          input.providerSessionId,
          input.capabilityVersion,
          generation,
          input.contractVersion,
          this.#owner,
          input.creationReceiptId,
          c.kind,
        );
      return this.#sessionView(
        this.#db
          .prepare("SELECT * FROM owned_sessions WHERE id=?")
          .get(sessionId),
      );
    });
  }
  sessions(scope) {
    const c = this.#scope(scope);
    return this.#db
      .prepare(
        "SELECT * FROM owned_sessions WHERE conversation=? AND runtime_owner=? ORDER BY generation",
      )
      .all(c.id, this.#owner)
      .map((r) => this.#sessionView(r));
  }
  confirmContract(scope, proof, input) {
    shape(input, ["contractVersion", "receiptId"]);
    identifier(input.contractVersion);
    identifier(input.receiptId);
    return this.#transaction(() => {
      const session = this.#session(scope, proof);
      if (session.contract_version !== input.contractVersion)
        throw new Error("Initialization contract version conflict");
      if (
        session.contract_receipt &&
        session.contract_receipt !== input.receiptId
      )
        throw new Error("Initialization contract receipt conflict");
      const duplicate = this.#receipt(
        session,
        input.receiptId,
        session.id,
        "contract",
        {
          contractVersion: input.contractVersion,
          ownershipEpoch: session.ownership_epoch,
        },
      );
      this.#db
        .prepare("UPDATE owned_sessions SET contract_receipt=? WHERE id=?")
        .run(input.receiptId, session.id);
      return { duplicate };
    });
  }
  #checkRestrictedBudget(session, task, message) {
    if (session.capability_version !== "codex-0.170.0-context-v1") return;
    const source = this.#db.prepare(`
      SELECT e.conversation,e.approval FROM managed_dispatches d
      JOIN managed_enrollments e ON e.id=d.enrollment
      JOIN managed_restricted_logins b ON b.enrollment=e.id AND b.launch=d.launch
      WHERE d.task=? AND d.message=? AND d.session=? AND e.conversation=?
    `).get(task, message, session.id, session.conversation);
    // Count all historical writers of the enrolled conversation, including
    // unresolved submits. BEGIN IMMEDIATE serializes this with markSubmitting.
    if (!source) throw new Error("Restricted login and dispatch association unavailable");
    const approvals = isIndependentApproval(source.approval) ? independentApprovals : ownerApprovals;
    if (approvals.includes(source.approval)) {
      const spent = this.#db.prepare(`SELECT count(*) AS n FROM managed_turns t JOIN managed_enrollments e
        ON e.conversation=t.conversation WHERE e.approval IN (${approvals.map(()=>"?")}) AND
          (t.submission_id IS NOT NULL OR t.status IN ('submitting','accepted','uncertain','completed','failed'))`)
        .get(...approvals).n;
      if (spent>=2) throw Object.assign(Error("Restricted shared budget exhausted"),{code:"dispatch_budget"});
    }
    const { count } = this.#db.prepare(`
      SELECT count(*) AS count FROM (SELECT 1 FROM owned_sessions s
      JOIN managed_turns t ON t.session=s.id
      WHERE s.conversation=? AND t.submission_id IS NOT NULL LIMIT 2)
    `).get(source.conversation);
    if (count >= 2)
      throw Object.assign(new Error("Restricted turn budget exhausted"), { code: "dispatch_budget" });
  }
  prepareTurn(scope, proof, input) {
    shape(input, ["taskId", "messageId", "references"]);
    identifier(input.taskId);
    identifier(input.messageId);
    if (!Array.isArray(input.references) || input.references.length > 32)
      throw new TypeError("Invalid reference budget");
    return this.#transaction(() => {
      const session = this.#session(scope, proof);
      if (!session.contract_receipt)
        throw new Error("Initialization contract is unconfirmed");
      const current = this.#db
        .prepare(
          `SELECT m.seq,m.id,m.body,m.conversation,t.status task_status
        FROM tasks t JOIN messages m ON t.message=m.id WHERE t.id=? AND m.id=?`,
        )
        .get(input.taskId, input.messageId);
      if (!current || current.conversation !== session.conversation)
        throw new Error("Task/message outside conversation scope");
      const seen = new Set([current.id]);
      const references = input.references.map((ref) => {
        shape(ref, [
          "messageId",
          "version",
          "authorizationId",
          "authorizationVersion",
        ]);
        identifier(ref.messageId);
        identifier(ref.authorizationId);
        positive(ref.authorizationVersion);
        if (ref.version !== 1)
          throw new TypeError("Unsupported canonical message version");
        if (seen.has(ref.messageId)) throw new Error("Duplicate reference");
        seen.add(ref.messageId);
        const row = this.#db
          .prepare("SELECT conversation FROM messages WHERE id=?")
          .get(ref.messageId);
        if (!row || row.conversation !== session.conversation)
          throw new Error("Reference outside conversation scope");
        return {
          messageId: ref.messageId,
          version: 1,
          authorizationId: ref.authorizationId,
          authorizationVersion: ref.authorizationVersion,
        };
      });
      const snapshot = JSON.stringify({
        current: {
          messageId: current.id,
          seq: current.seq,
          body: current.body,
        },
        references,
      });
      const prior = this.#db
        .prepare("SELECT * FROM managed_turns WHERE task=?")
        .get(input.taskId);
      if (prior) {
        if (
          prior.session !== session.id ||
          prior.ownership_epoch !== session.ownership_epoch ||
          prior.input_json !== snapshot
        )
          throw new Error("Task reservation or input snapshot conflict");
        return { turn: this.#turnView(prior), duplicate: true };
      }
      if (current.task_status !== "queued")
        throw new Error("Legacy/nonqueued task cannot be adopted");
      this.#checkRestrictedBudget(session, input.taskId, input.messageId);
      const turnId = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO managed_turns(id,conversation,session,generation,ownership_epoch,task,message,input_json,input_seq,status,writer_held)
        VALUES(?,?,?,?,?,?,?,?,?,'prepared',1)`,
        )
        .run(
          turnId,
          session.conversation,
          session.id,
          session.generation,
          session.ownership_epoch,
          input.taskId,
          input.messageId,
          snapshot,
          current.seq,
        );
      this.#db
        .prepare(
          "UPDATE owned_sessions SET prepared_cursor=max(prepared_cursor,?) WHERE id=?",
        )
        .run(current.seq, session.id);
      return {
        turn: this.#turnView(this.#turn(session, turnId)),
        duplicate: false,
      };
    });
  }
  markSubmitting(scope, proof, input) {
    shape(input, ["turnId", "submissionId"]);
    identifier(input.submissionId);
    return this.#transaction(() => {
      const session = this.#session(scope, proof),
        turn = this.#turn(session, input.turnId);
      if (
        turn.status === "submitting" &&
        turn.submission_id === input.submissionId
      )
        return { turn: this.#turnView(turn), shouldSubmit: false };
      if (turn.status !== "prepared")
        throw new Error("Invalid submission state transition");
      this.#checkRestrictedBudget(session, turn.task, turn.message);
      this.#db
        .prepare(
          "UPDATE managed_turns SET status='submitting',submission_id=? WHERE id=?",
        )
        .run(input.submissionId, turn.id);
      this.#taskState(turn, ["queued"], "uncertain");
      return {
        turn: this.#turnView(this.#turn(session, turn.id)),
        shouldSubmit: true,
      };
    });
  }
  acceptTurn(scope, proof, input) {
    shape(input, ["turnId", "submissionId", "providerTurnId", "receiptId"]);
    identifier(input.submissionId);
    identifier(input.providerTurnId);
    identifier(input.receiptId);
    return this.#transaction(() => {
      const session = this.#session(scope, proof),
        turn = this.#turn(session, input.turnId);
      if (
        turn.submission_id !== input.submissionId ||
        (turn.provider_turn && turn.provider_turn !== input.providerTurnId)
      )
        throw new Error("Provider submission/turn identity conflict");
      const duplicate = this.#receipt(
        session,
        input.receiptId,
        turn.id,
        "accepted",
        {
          submissionId: input.submissionId,
          providerTurnId: input.providerTurnId,
        },
      );
      if (duplicate) return { turn: this.#turnView(turn), duplicate: true };
      if (
        !["submitting", "uncertain"].includes(turn.status) ||
        turn.provider_turn
      )
        throw new Error("Invalid acceptance state transition");
      this.#db
        .prepare(
          "UPDATE managed_turns SET status='accepted',provider_turn=?,accept_receipt=?,uncertain_reason=NULL WHERE id=?",
        )
        .run(input.providerTurnId, input.receiptId, turn.id);
      this.#taskState(turn, ["uncertain"], "accepted");
      this.#db
        .prepare(
          "UPDATE owned_sessions SET accepted_cursor=max(accepted_cursor,?) WHERE id=?",
        )
        .run(turn.input_seq, session.id);
      return {
        turn: this.#turnView(this.#turn(session, turn.id)),
        duplicate: false,
      };
    });
  }
  markUncertain(scope, proof, input) {
    shape(input, ["turnId", "reason"]);
    if (
      ![
        "submission_unknown",
        "connection_lost",
        "restart_unreconciled",
      ].includes(input.reason)
    )
      throw new TypeError("Unsupported uncertainty reason");
    return this.#transaction(() => {
      const session = this.#session(scope, proof),
        turn = this.#turn(session, input.turnId);
      if (!["submitting", "accepted", "uncertain"].includes(turn.status))
        throw new Error("Invalid uncertainty state transition");
      this.#db
        .prepare(
          "UPDATE managed_turns SET status='uncertain',uncertain_reason=? WHERE id=?",
        )
        .run(input.reason, turn.id);
      this.#taskState(turn, ["accepted", "uncertain"], "uncertain");
      return this.#turnView(this.#turn(session, turn.id));
    });
  }
  #terminal(scope, proof, input, status) {
    identifier(input.providerTurnId);
    identifier(input.receiptId);
    return this.#transaction(() => {
      const session = this.#session(scope, proof),
        turn = this.#turn(session, input.turnId);
      if (!turn.provider_turn || turn.provider_turn !== input.providerTurnId)
        throw new Error("Provider turn identity conflict");
      const payload = {
        providerTurnId: input.providerTurnId,
        status,
        ...(status === "completed" ? { result: input.result } : {}),
      };
      const duplicate = this.#receipt(
        session,
        input.receiptId,
        turn.id,
        status,
        payload,
      );
      if (duplicate)
        return {
          turn: this.#turnView(turn),
          outbox: this.#outbox(turn.id),
          duplicate: true,
        };
      if (!["accepted", "uncertain"].includes(turn.status))
        throw new Error("Terminal receipt/final conflict");
      if (status === "completed") {
        this.#db
          .prepare("INSERT INTO managed_results VALUES(?,?)")
          .run(turn.id, input.result.text);
        const c = this.#scope(scope);
        this.#db
          .prepare(
            `INSERT INTO managed_outbox(id,logical_key,turn_id,conversation,target_json,status)
          VALUES(?,?,?,?,?,'pending')`,
          )
          .run(
            randomUUID(),
            `managed-turn:${turn.id}:final`,
            turn.id,
            c.id,
            JSON.stringify({
              projectId: c.project,
              channelId: c.channel,
              agentId: c.agent,
              conversationId: c.id,
            }),
          );
      }
      this.#db
        .prepare(
          "UPDATE managed_turns SET status=?,writer_held=0,terminal_receipt=?,uncertain_reason=NULL WHERE id=?",
        )
        .run(status, input.receiptId, turn.id);
      this.#taskState(
        turn,
        ["accepted", "uncertain"],
        status === "completed" ? "completed" : "uncertain",
      );
      if (status === "completed") {
        const outbox = this.#outbox(turn.id);
        joinManagedDelivery(this.#db, outbox.id);
      }
      return {
        turn: this.#turnView(this.#turn(session, turn.id)),
        outbox: this.#outbox(turn.id),
        duplicate: false,
      };
    });
  }
  completeTurn(scope, proof, input) {
    shape(input, ["turnId", "providerTurnId", "receiptId", "result"]);
    shape(input.result, ["text"]);
    const text = input.result.text;
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.includes("\0") ||
      !text.isWellFormed() ||
      Buffer.byteLength(text) > 200000
    )
      throw new TypeError("Invalid result text budget");
    return this.#terminal(scope, proof, input, "completed");
  }
  endTurn(scope, proof, input) {
    shape(input, ["turnId", "providerTurnId", "receiptId", "status"]);
    if (!["failed", "interrupted"].includes(input.status))
      throw new TypeError("Unsupported terminal status");
    return this.#terminal(scope, proof, input, input.status);
  }
  confirmStopped(scope, proof, input) {
    shape(input, ["providerSessionId", "receiptId", "kind"]);
    if (input.kind !== "physical-process-stopped")
      throw new TypeError(
        "Physical process stop confirmation required; time is not evidence",
      );
    identifier(input.providerSessionId);
    identifier(input.receiptId);
    return this.#transaction(() => {
      const session = this.#session(scope, proof);
      if (session.provider_session !== input.providerSessionId)
        throw new Error("Provider session identity conflict");
      this.#receipt(session, input.receiptId, session.id, "physical-stop", {
        providerSessionId: input.providerSessionId,
        ownershipEpoch: session.ownership_epoch,
      });
      for (const turn of this.#db
        .prepare(
          "SELECT * FROM managed_turns WHERE session=? AND writer_held=1",
        )
        .all(session.id)) {
        const previous =
          turn.status === "prepared"
            ? "queued"
            : turn.status === "accepted"
              ? "accepted"
              : "uncertain";
        this.#taskState(turn, [previous], "uncertain");
      }
      this.#db
        .prepare(
          `UPDATE managed_turns SET status=CASE WHEN status='prepared' THEN 'interrupted' ELSE 'uncertain' END,
        writer_held=0,uncertain_reason=CASE WHEN status='prepared' THEN NULL ELSE 'physical_stop_unreconciled' END
        WHERE session=? AND writer_held=1`,
        )
        .run(session.id);
      this.#db
        .prepare(
          "UPDATE owned_sessions SET state='released',stop_receipt=?,ownership_epoch=ownership_epoch+1 WHERE id=?",
        )
        .run(input.receiptId, session.id);
      return this.#sessionView(
        this.#db
          .prepare("SELECT * FROM owned_sessions WHERE id=?")
          .get(session.id),
      );
    });
  }
  turn(scope, proof, turnId) {
    return this.#turnView(
      this.#turn(
        this.#session(scope, proof, { released: true }),
        turnId,
        false,
      ),
    );
  }
  unsettled(scope, proof) {
    const session = this.#session(scope, proof, { released: true });
    return this.#db
      .prepare(
        "SELECT * FROM managed_turns WHERE session=? AND status IN ('prepared','submitting','accepted','uncertain') ORDER BY rowid",
      )
      .all(session.id)
      .map((r) => ({
        id: r.id,
        status: r.status,
        providerTurnId: r.provider_turn,
        submissionId: r.submission_id,
        writerHeld: r.writer_held === 1,
      }));
  }
  #outbox(turnId) {
    const row = this.#db
      .prepare(
        `SELECT o.*,r.text FROM managed_outbox o JOIN managed_results r ON r.turn_id=o.turn_id WHERE o.turn_id=?`,
      )
      .get(turnId);
    return row
      ? {
          id: row.id,
          logicalDeliveryKey: row.logical_key,
          turnId: row.turn_id,
          status: row.status,
          target: JSON.parse(row.target_json),
          result: { text: row.text },
        }
      : null;
  }
  outbox(scope, proof, turnId) {
    const session = this.#session(scope, proof, { released: true });
    const turn = this.#turn(session, turnId, false);
    return this.#outbox(turn.id);
  }
}
