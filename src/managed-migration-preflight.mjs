import { ownerApproval, ownerSuccessorChannelId, ownerRenewalChannelId, ownerPilotChannelId, matchesPilotChannel } from "./managed-owner-pilot-contract.mjs";
import { sameSessionAnchor } from "./native.mjs";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { DatabaseSync, constants as sqlite } from "node:sqlite";
import { types } from "node:util";
import { managedSendTargetMetadata } from "./managed-outbound-store.mjs";

const MiB = 1024 * 1024;
const MAX_FILE_BYTES = 16 * MiB;
const MAX_ROWS = 4096;
const MAX_OUTPUT_BYTES = MiB;
// Whitespace-folded canonical SQLite catalog, including constraints and triggers.
const schemaCatalogs = new Map([
  [5, { objects: 70, digest: "6583175fbb74be8220e652120b98b74729630cd69d362cabe9e91044939b34a4" }],
  [6, { objects: 73, digest: "39a6e5a06205ae1232a5eaf5ef59ca5ce08022b0bbb4f976d425efb7840932b6" }],
]);
const successorCatalog = {objects:80,digest:"46e4b2a5935c52f41d4b504edb410bf3f15d59348a3e2784f3e2df81824bbd5a"};
const id = (value) =>
  typeof value === "string" && value.isWellFormed() && !!value.trim() &&
  !/[\x00-\x1f\x7f-\x9f]/u.test(value) && Buffer.byteLength(value) <= 512
    ? value : null;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const hexDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const shape = (value, keys) =>
  record(value) && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));

class PreflightError extends Error {
  constructor(code) {
    super("Managed migration preflight unavailable");
    this.code = code;
  }
}
const fail = (code) => { throw new PreflightError(code); };
const fileStat = (path) => lstatSync(path, { bigint: true });
const descriptorStat = (fd) => fstatSync(fd, { bigint: true });
const sameFile = (a, b) => a.isFile() && b.isFile() &&
  ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);

function verifyNamed(file) {
  try {
    if (realpathSync(file.path) === file.path &&
        sameFile(file.stat, fileStat(file.path)) &&
        sameFile(file.stat, descriptorStat(file.fd))) return;
  } catch {}
  fail("snapshot_changed");
}

function readCopy(file, keepBytes) {
  const size = Number(file.stat.size);
  const buffer = Buffer.alloc(keepBytes ? size : Math.min(size, 64 * 1024));
  const hasher = createHash("sha256");
  const header = Buffer.alloc(Math.min(size, 100));
  let offset = 0;
  while (offset < size) {
    const start = keepBytes ? offset : 0;
    const length = readSync(file.fd, buffer, start, Math.min(size - offset, buffer.length - start), offset);
    if (length === 0) fail("snapshot_changed");
    const chunk = buffer.subarray(start, start + length);
    if (offset < header.length) chunk.copy(header, offset, 0, Math.min(length, header.length - offset));
    hasher.update(chunk);
    offset += length;
  }
  verifyNamed(file);
  return { digest: hasher.digest("hex"), header, bytes: keepBytes ? buffer : null };
}

function openCopy(path) {
  let fd;
  try {
    const stat = fileStat(path);
    if (!stat.isFile() || realpathSync(path) !== path) fail("snapshot_unavailable");
    if (stat.size > MAX_FILE_BYTES) fail("file_budget_exceeded");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = { path, stat, fd };
    verifyNamed(file);
    return file;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof PreflightError) throw error;
    fail("snapshot_unavailable");
  }
}

function verifyNoSidecars(path) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      fileStat(path + suffix);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      fail("sqlite_snapshot_invalid");
    }
    fail("sqlite_snapshot_has_sidecars");
  }
}

function checkHeader(file, header) {
  // Accept standalone rollback-format copies only. SQLite must not enter WAL
  // or attempt hot-journal recovery as a side effect of opening a copy.
  const encodedPageBytes = header.length >= 100 ? header.readUInt16BE(16) : 0;
  const pageBytes = encodedPageBytes === 1 ? 65536 : encodedPageBytes;
  if (header.length < 100 || header.toString("ascii", 0, 16) !== "SQLite format 3\0" ||
      header[18] !== 1 || header[19] !== 1 || pageBytes < 512 || pageBytes > 65536 ||
      (pageBytes & (pageBytes - 1)) !== 0 || Number(file.stat.size) % pageBytes !== 0)
    fail("sqlite_snapshot_invalid");
  if (header.readUInt32BE(24) === header.readUInt32BE(92) &&
      header.readUInt32BE(28) !== Number(file.stat.size) / pageBytes)
    fail("sqlite_snapshot_invalid");
}

// Fixed ledger projections. Only target/receipt metadata JSON leaves SQLite, and
// only for private validation below. Body/result/input JSON are never selected.
const tables = {
  agents: "project id",
  channels: "project id kind main_agent",
  conversations: "id project channel agent",
  messages: "id project channel agent conversation source_key actor seq",
  tasks: "id message status",
  owned_sessions: "id conversation provider provider_session generation contract_version ownership_epoch state contract_receipt stop_receipt runtime_owner",
  managed_turns: "id conversation session generation ownership_epoch task message input_seq status writer_held submission_id provider_turn accept_receipt terminal_receipt",
  managed_receipts: "session receipt turn_id kind",
  managed_results: "turn_id",
  managed_outbox: "id logical_key turn_id conversation status target_json",
  managed_enrollments: "id conversation approval authorization_version profile owner",
  managed_launches: "id enrollment state stop_receipt owner",
  managed_workspace_reservations: "launch",
  managed_processes: "launch role exit_receipt",
  managed_dispatches: "id enrollment task message source_key launch session generation epoch",
  managed_dispatch_targets: "dispatch target_json",
  managed_enrollment_lifecycle: "enrollment state",
  managed_send_targets: "dispatch target_json target_digest",
  managed_deliveries: "outbox_id logical_key runtime_owner dispatch target_digest endpoint_id state attempt_id attempted_at external_message_id receipt_id receipt_json",
  managed_delivery_capacity: "slot outbox_id",
};

const tablesV6 = { ...tables, managed_restricted_logins: "enrollment launch" };
const allowedPragmas = new Map([
  ["user_version", null], ["integrity_check", "1"], ["foreign_key_check", null],
]);
const scalarColumns = new Set(["seq", "generation", "ownership_epoch", "epoch",
  "authorization_version", "input_seq", "writer_held", "attempted_at", "slot"]);
const metadataBytes = new Map([["target_json", 16384], ["receipt_json", 8192]]);
function readOnlySQL(action, name, argument, database, origin) {
  if (origin !== null && origin !== undefined) return sqlite.SQLITE_DENY;
  switch (action) {
    case sqlite.SQLITE_SELECT: return sqlite.SQLITE_OK;
    case sqlite.SQLITE_TRANSACTION:
      return name === "BEGIN" ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
    case sqlite.SQLITE_READ:
      // SQLite reports SELECT 1 FROM a real table as a whole-table read with
      // an empty column and no database name.
      return (database === "main" || (database === null && argument === "" &&
        Object.hasOwn(tablesV6, name))) ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
    case sqlite.SQLITE_FUNCTION:
      return ["count", "typeof", "length"].includes(argument) ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
    case sqlite.SQLITE_PRAGMA:
      return allowedPragmas.has(name) && allowedPragmas.get(name) === (argument ?? null)
        ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
    default: return sqlite.SQLITE_DENY;
  }
}

function verifySchema(db, expected) {
  const candidates = expected===schemaCatalogs.get(6) ? [expected,successorCatalog] : [expected];
  const rows = db.prepare(`
    SELECT name, type, tbl_name,
      CASE WHEN length(CAST(sql AS BLOB)) <= 4096 THEN sql ELSE NULL END AS sql
    FROM sqlite_schema LIMIT ?
  `).all(Math.max(...candidates.map(c=>c.objects)) + 1);
  const match=candidates.find(c=>c.objects===rows.length);
  if (!match) fail("sqlite_schema_invalid");
  rows.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
  const catalog = rows.map(({ name, type, tbl_name, sql }) =>
    [name, type, tbl_name, sql?.replace(/\s+/g, " ").trim() ?? null]);
  if (hash(JSON.stringify(catalog)) !== match.digest) fail("sqlite_schema_invalid");
}

function readLedger(file, maxRows) {
  let db;
  try {
    db = new DatabaseSync(file.path, {
      readOnly: true, timeout: 0, enableForeignKeyConstraints: false, allowExtension: false,
    });
    db.setAuthorizer(readOnlySQL);
    db.exec("BEGIN"); // A read transaction on the read-only handle, released at close.
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const catalog = schemaCatalogs.get(version);
    if (!catalog) fail("sqlite_version_unsupported");
    verifySchema(db, catalog);
    const projections = version === 6 ? tablesV6 : tables;
    const counts = {};
    let remaining = maxRows;
    for (const table of Object.keys(projections)) {
      const count = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM "${table}" LIMIT ?)`)
        .get(remaining + 1).n;
      if (count > remaining) fail("row_budget_exceeded");
      counts[table] = count;
      remaining -= count;
    }
    const integrityRow = db.prepare("PRAGMA integrity_check(1)").get();
    const integrity = integrityRow?.integrity_check === "ok" ? "ok" : "violations";
    if (integrity !== "ok")
      return { version, counts, integrity, foreignKeys: "unavailable", rows: null };
    const foreignKeys = db.prepare("PRAGMA foreign_key_check").get() ? "violations" : "ok";
    const rows = {};
    for (const [table, columns] of Object.entries(projections)) {
      const projection = columns.split(" ").map((name) => {
        const column = `v."${name}"`;
        const predicate = scalarColumns.has(name)
          ? `typeof(${column})='integer' AND ${column} BETWEEN 0 AND 9007199254740991`
          : `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) <= ${metadataBytes.get(name) ?? 512}`;
        return `CASE WHEN ${predicate} THEN ${column} ELSE NULL END AS "${name}"`;
      });
      // Qualify columns so SQLite cannot interpret misspelled quoted names as strings.
      rows[table] = db.prepare(`SELECT ${projection.join(", ")} FROM "${table}" AS v LIMIT ?`)
        .all(counts[table] + 1);
      if (rows[table].length !== counts[table]) fail("snapshot_changed");
    }
    return { version, counts, integrity, foreignKeys, rows };
  } catch (error) {
    if (error instanceof PreflightError) throw error;
    fail("sqlite_snapshot_invalid");
  } finally {
    db?.close();
  }
}

const coreCollections = ["projects", "messages", "deliveries", "decisions", "events"];
function readCore(bytes, maxRows) {
  let core;
  try {
    core = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("core_snapshot_invalid");
  }
  if (!record(core) || core.version !== 1 ||
      !coreCollections.every((key) => Array.isArray(core[key]))) fail("core_snapshot_invalid");
  let count = coreCollections.reduce((sum, key) => sum + core[key].length, 0);
  if (Object.hasOwn(core, "history")) {
    if (!Array.isArray(core.history)) fail("core_snapshot_invalid");
    count += core.history.length;
  }
  const routes = core.managedRuntimeRoutes;
  if (routes !== undefined) {
    if (!record(routes) || routes.version !== 1 || !Array.isArray(routes.activations))
      fail("core_snapshot_invalid");
    for (const activation of routes.activations) {
      if (!Array.isArray(activation?.sources)) fail("core_snapshot_invalid");
      count += 1 + activation.sources.length;
    }
  }
  for (const project of core.projects) {
    if (project?.history === undefined) continue;
    if (!Array.isArray(project.history)) fail("core_snapshot_invalid");
    count += project.history.length;
  }
  if (count > maxRows) fail("row_budget_exceeded");
  return core;
}

function typedRoom(chatType, chatId) {
  if (!id(chatId)) return null;
  if (chatType === "p2p") return "private:" + chatId;
  if (chatType === "group") return "group:" + chatId;
  return null;
}

const keyOf = (...values) => JSON.stringify(values);
function index(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const value = key(row);
    if (value === null) continue;
    result.set(value, result.has(value) ? null : row);
  }
  return result;
}

// Stored identity only. A matching digest cannot establish that a writer exited.
function ownerCheckpoint(core, projectId) {
  const projects = core.projects.filter(p => p?.id === projectId);
  const p = projects.length === 1 ? projects[0] : null;
  const native = p?.nativeSessions?.owner;
  const a = native?.anchor;
  const revision = p?.bindingRevision === undefined ? 0 : p.bindingRevision;
  const matched = sameSessionAnchor(a, a) && a.providerKey === "session_id" &&
    a.harness === "codex" && a.harness === p.harness && a.worktreeId === p.worktreeId &&
    a.workspacePath === p.workspacePath && id(p.terminalHandle) &&
    p.terminalHandle === native.terminalHandle && Number.isSafeInteger(revision) && revision >= 0;
  const handoff = p?.ownerTerminalHandoff;
  const phase = p && handoff === undefined ? "unprepared" :
    ["prepared", "active"].includes(handoff?.phase) ? handoff.phase : "unknown";
  return {
    phase,
    bindingDigest: matched ? hash(JSON.stringify([projectId, p.terminalHandle, revision,
      a.worktreeId, a.workspacePath, a.harness, a.providerKey, a.providerId, a.transcriptPath])) : null,
  };
}

function inspectCore(core, scope, issue) {
  const { projectId, channelId, agentId } = scope;
  const belongs = (row) => row?.projectId === projectId;
  const projects = core.projects.filter((row) => row?.id === projectId);
  if (projects.length !== 1) issue(projects.length ? "duplicate_original_id" : "scope_missing");
  const selected = { inbound: [], deliveries: [], outbound: [], decisions: [], events: [] };
  const sourceFacts = { inbound: new Map(), deliveries: new Map() };
  const deliveryIndex = index(core.deliveries.filter(belongs), (row) => id(row.id));

  function add(bucket, row, extra = {}) {
    const originalId = id(row.id);
    if (!originalId) issue("missing_original_id");
    selected[bucket].push({ id: originalId, ...extra });
  }
  function legacySources(bucket, rows) {
    for (const row of rows.filter(belongs)) {
      const room = typedRoom(row.source?.chatType, row.source?.chatId);
      if (room && room !== channelId) continue;
      const target = id(row.target?.id);
      if (target && target !== agentId) continue;
      const sourceKey = id(row.source?.messageId ?? row.source?.eventId);
      const actorId = id(row.source?.actorId);
      if (!room || !target || !sourceKey || !actorId ||
          !["feishu", "feishu-recovered"].includes(row.source?.source)) {
        issue("core_scope_unattributed", id(row.id));
        continue;
      }
      add(bucket, row, { sourceKey });
      const facts = sourceFacts[bucket];
      if (facts.has(sourceKey)) issue("source_join_conflict", sourceKey);
      facts.set(sourceKey, facts.has(sourceKey) ? null : {
        id: id(row.id), actorId, eventId: id(row.source.eventId),
      });
      if (bucket === "deliveries" && row.status !== "cancelled")
        issue("core_task_unresolved", id(row.id));
    }
  }
  legacySources("inbound", core.messages.filter((row) => row?.direction === "inbound"));
  legacySources("deliveries", core.deliveries);
  for (const row of core.messages.filter((row) => belongs(row) && row.direction === "outbound")) {
    const origin = deliveryIndex.get(row.replyTo);
    const room = typedRoom(origin?.source?.chatType, origin?.source?.chatId);
    const target = id(row.target?.id);
    if ((room && room !== channelId) || (target && target !== agentId)) continue;
    if (!room || !target || origin.target?.id !== target ||
        (row.chatId !== undefined && row.chatId !== origin.source.chatId)) {
      issue("core_scope_unattributed", id(row.id));
      continue;
    }
    const externalMessageId = row.status === "sent" ? id(row.externalId) : null;
    const state = ["queued", "sending", "sent", "uncertain", "cancelled"].includes(row.status)
      ? row.status : "unknown";
    add("outbound", row, { coreDeliveryId: id(origin.id), externalMessageId, state });
    if (state !== "cancelled" && !externalMessageId)
      issue("core_receipt_unresolved", id(row.id));
  }
  for (const row of core.decisions.filter(belongs)) {
    const room = typedRoom(row.chatType, row.chatId);
    const target = id(row.target?.id);
    if ((room && room !== channelId) || (target && target !== agentId)) continue;
    if (!room || !target) {
      issue("core_scope_unattributed", id(row.id));
      continue;
    }
    add("decisions", row, { externalMessageId: id(row.messageId) });
    if (!["cancelled", "resolved", "superseded", "expired"].includes(row.status))
      issue("core_decision_unresolved", id(row.id));
  }
  // Core event IDs encode the original source key. A scope comes from an
  // actual inbound message, never the shape of a room or a time correlation.
  const knownEvents = index(core.messages.filter((row) => belongs(row) &&
    row.direction === "inbound" && id(row.source?.messageId ?? row.source?.eventId)),
  (row) => `${projectId}:message:${row.source.messageId ?? row.source.eventId}`);
  for (const row of core.events.filter(belongs)) {
    const original = knownEvents.get(row.id);
    if (!original) {
      issue("core_scope_unattributed", id(row.id));
      continue;
    }
    if (typedRoom(original.source.chatType, original.source.chatId) === channelId &&
        original.target?.id === agentId) add("events", row);
  }
  if ((projects[0]?.history?.length ?? 0) || core.history?.some(belongs))
    issue("core_history_unattributed");
  if (coreCollections.slice(1).some((key) => core[key].some((row) => !id(row?.projectId))))
    issue("core_scope_unattributed");
  for (const list of Object.values(selected)) {
    if (new Set(list.map((row) => row.id)).size !== list.length)
      issue("duplicate_original_id");
  }
  return { selected, ...sourceFacts };
}

function matchesTarget(raw, digest, routerRaw, dispatch, message, enrollment, scope, activation) {
  if (!raw || !hexDigest(digest) || hash(raw) !== digest) return null;
  try {
    const target = JSON.parse(raw);
    const router = JSON.parse(routerRaw);
    const {
      version, projectId, channelId, agentId, conversationId, ownerId,
      endpointId, actorId, sourceKey, authorizationVersion, ...metadata
    } = target;
    managedSendTargetMetadata(metadata);
    if (version !== 1 || projectId !== scope.projectId || channelId !== scope.channelId ||
        agentId !== scope.agentId || conversationId !== message.conversation ||
        sourceKey !== dispatch.source_key || actorId !== message.actor ||
        authorizationVersion !== enrollment.authorization_version ||
        metadata.approvalId !== enrollment.approval ||
        !(typedRoom(metadata.chatType, metadata.externalChatId) === channelId ||
          (ownerApproval(activation?.approvalId) && metadata.approvalId === activation.approvalId &&
            matchesPilotChannel(activation.approvalId, scope, metadata.chatType, metadata.externalChatId))) ||
        !id(ownerId) || !id(endpointId) || !shape(router, ["ownerId", "endpointId"]) ||
        router.ownerId !== ownerId || router.endpointId !== endpointId) return null;
    if (activation && (ownerId !== activation.endpoint?.ownerId ||
        endpointId !== activation.endpoint?.endpointId || actorId !== activation.actorId ||
        metadata.appId !== activation.endpoint?.appId || metadata.brand !== activation.endpoint?.brand ||
        metadata.approvalId !== activation.approvalId || metadata.approvalRevision !== activation.approvalRevision ||
        metadata.externalChatId !== activation.sourceAudience?.externalChatId ||
        metadata.chatType !== activation.sourceAudience?.chatType ||
        metadata.targetId !== activation.targetId || metadata.bindingRevision !== activation.bindingRevision))
      return null;
    return { endpointId, targetDigest: digest };
  } catch {
    return null;
  }
}

function outboxTargetMatches(outbox, scope, conversationId) {
  try {
    const target = JSON.parse(outbox.target_json);
    return shape(target, ["projectId", "channelId", "agentId", "conversationId"]) &&
      Object.keys(scope).every((key) => target[key] === scope[key]) &&
      target.conversationId === conversationId;
  } catch {
    return false;
  }
}

const stateHoldsCapacity = (state) => state === "sending" || state === "uncertain";

function receiptMatches(row, target) {
  if (!target || row.target_digest !== target.targetDigest || row.endpoint_id !== target.endpointId ||
      !id(row.attempt_id) || !positive(row.attempted_at) || !id(row.external_message_id) ||
      !id(row.receipt_id) || !row.receipt_json) return false;
  try {
    const receipt = JSON.parse(row.receipt_json);
    return shape(receipt, ["attemptId", "targetDigest", "externalMessageId", "receiptId"]) &&
      receipt.attemptId === row.attempt_id && receipt.targetDigest === row.target_digest &&
      receipt.externalMessageId === row.external_message_id && receipt.receiptId === row.receipt_id;
  } catch {
    return false;
  }
}

function inspectLedger(core, rows, scope, issue) {
  const { projectId, channelId, agentId } = scope;
  const sameRoom = (row) => row.project === projectId && row.channel === channelId;
  const sameScope = (row) => sameRoom(row) && row.agent === agentId;
  const conversations = rows.conversations.filter(sameScope);
  const channel = rows.channels.find((row) => row.project === projectId && row.id === channelId);
  const channelKind = channelId.startsWith("group:") ? "group" : "private";
  if (!rows.agents.some((row) => row.project === projectId && row.id === agentId) || !channel)
    issue("scope_missing");
  else if (channel.kind !== channelKind) issue("scope_kind_conflict");
  if (conversations.length > 1) issue("source_join_conflict");

  const conversation = conversations[0];
  const conversationId = id(conversation?.id);
  const inConversation = (row) => conversationId !== null && row.conversation === conversationId;
  if (conversation && !conversationId) issue("missing_original_id");

  const enrollments = rows.managed_enrollments.filter(inConversation);
  const enrollmentIndex = index(enrollments, (row) => id(row.id));
  const localDispatches = rows.managed_dispatches.filter((row) => enrollmentIndex.has(row.enrollment));
  const dispatchIndex = index(localDispatches, (row) => id(row.message));
  const taskIndex = index(rows.tasks, (row) => id(row.message));
  const targets = index(rows.managed_send_targets, (row) => id(row.dispatch));
  const routerTargets = index(rows.managed_dispatch_targets, (row) => id(row.dispatch));
  const deliveries = index(rows.managed_deliveries, (row) => id(row.outbox_id));
  const outboxByTurn = index(rows.managed_outbox, (row) => id(row.turn_id));
  const resultByTurn = index(rows.managed_results, (row) => id(row.turn_id));
  const turnsByMessage = index(rows.managed_turns, (row) => id(row.message));
  const sessions = rows.owned_sessions.filter(inConversation);
  const sessionById = index(sessions, (row) => id(row.id));
  const sessionReceipts = index(rows.managed_receipts, (row) => keyOf(row.session, row.receipt));
  const launchRows = rows.managed_launches.filter((row) => enrollmentIndex.has(row.enrollment));
  const launchById = index(launchRows, (row) => id(row.id));
  const reserved = new Set(rows.managed_workspace_reservations.map((row) => row.launch));
  const processUnknown = new Set(rows.managed_processes.filter((row) => !id(row.exit_receipt)).map((row) => row.launch));
  const heldOutboxes = new Set(rows.managed_delivery_capacity.map((row) => row.outbox_id));
  const activations = (core.managedRuntimeRoutes?.activations ?? []).filter((row) =>
    row.scope?.projectId === projectId && row.scope?.channelId === channelId);
  const localActivations = activations.filter((row) => row.scope.agentId === agentId);
  if (activations.some((row) => !id(row.scope.agentId))) issue("core_scope_unattributed");
  if (localActivations.length > 1) issue("source_join_conflict");
  const activation = localActivations[0];
  const activationId = id(activation?.activationId);
  const coreSources = index(activation?.sources ?? [], (row) => id(row?.sourceKey));
  if (activation) {
    if (!activationId) issue("missing_original_id");
    if (activation.state !== "enabled") issue("activation_unresolved", activationId);
    if ((activation.enrollmentId !== null || activation.state === "enabled") &&
        !enrollmentIndex.get(activation.enrollmentId)) issue("source_join_conflict", activationId);
    for (const source of activation.sources) {
      if (!id(source?.sourceKey)) issue("missing_original_id");
      else if (!["managed", "legacy"].includes(source.route) ||
               !["admitted", "blocked"].includes(source.state))
        issue("source_unresolved", source.sourceKey);
    }
  }

  const { inbound, deliveries: legacyDeliveries, selected } = inspectCore(core, scope, issue);
  const sourceKeys = new Set();
  const messages = rows.messages.filter((row) => {
    if (sameScope(row) && inConversation(row)) return true;
    if (sameScope(row) || inConversation(row) ||
        (row.project === projectId && (!row.channel || (sameRoom(row) && !row.agent))))
      issue("source_join_conflict");
    return false;
  });
  const receipts = [];
  const turns = [];
  const tasks = [];
  const sources = [];
  const matchedDispatches = new Set();
  const matchedTurns = new Set();
  const matchedOutboxes = new Set();
  for (const message of messages) {
    const sourceKey = id(message.source_key);
    const messageId = id(message.id);
    if (!sourceKey || !messageId || !positive(message.seq) || !id(message.actor))
      issue("missing_original_id", messageId);
    if (sourceKeys.has(sourceKey)) issue("source_join_conflict", sourceKey);
    sourceKeys.add(sourceKey);
    const task = taskIndex.get(message.id);
    const taskId = id(task?.id);
    if (!taskId) issue("missing_task_mapping", messageId);
    else {
      const state = ["queued", "accepted", "completed", "uncertain"].includes(task.status)
        ? task.status : "unknown";
      tasks.push({ taskId, messageId, state });
      if (state !== "completed") issue("task_unresolved", taskId);
    }

    let sourceEventId = null;
    let coreMessageId = null;
    let coreDeliveryId = null;
    let dispatchId = null;
    let validTarget = null;
    const originalCore = inbound.get(sourceKey);
    const originalDelivery = legacyDeliveries.get(sourceKey);
    const coreSource = coreSources.get(sourceKey);
    const dispatch = dispatchIndex.get(message.id);
    const enrollment = enrollmentIndex.get(dispatch?.enrollment);
    const sourceDispatch = dispatch && enrollment && id(dispatch.id) &&
      dispatch.task === taskId && dispatch.source_key === sourceKey ? dispatch : null;
    if (dispatch || coreSource?.route === "managed") {
      if (sourceDispatch) {
        const target = targets.get(sourceDispatch.id);
        validTarget = matchesTarget(target?.target_json, target?.target_digest,
          routerTargets.get(sourceDispatch.id)?.target_json, sourceDispatch,
          message, enrollment, scope, activation);
        if (!validTarget) issue("target_mapping_missing", sourceDispatch.id);
      }
      if (sourceDispatch && coreSource?.route === "managed" &&
          coreSource.state === "admitted" && coreSource.dispatchId === sourceDispatch.id &&
          activation.enrollmentId === enrollment.id && activation.approvalId === enrollment.approval &&
          activation.profileId === enrollment.profile && activation.actorId === message.actor &&
          !originalCore && !originalDelivery) {
        dispatchId = sourceDispatch.id;
        matchedDispatches.add(dispatchId);
        sourceEventId = id(coreSource.eventId);
      } else issue("source_join_conflict", sourceKey);
    } else if (originalCore && originalDelivery &&
        originalCore.actorId === message.actor && originalDelivery.actorId === message.actor &&
        originalCore.eventId === originalDelivery.eventId) {
      coreMessageId = originalCore.id;
      coreDeliveryId = originalDelivery.id;
      sourceEventId = originalCore.eventId;
    } else {
      issue(originalCore && originalDelivery ? "source_join_conflict" : "source_mapping_missing", sourceKey);
    }
    sources.push({ sourceKey, seq: message.seq, messageId, taskId, eventId: sourceEventId,
      activationId: dispatchId ? activationId : null, dispatchId, coreMessageId, coreDeliveryId });

    const turn = turnsByMessage.get(message.id);
    if (!turn) {
      if (dispatch) issue("turn_mapping_missing", dispatchId);
      continue;
    }
    const turnId = id(turn.id);
    const session = sessionById.get(turn.session);
    const launch = launchById.get(sourceDispatch?.launch);
    // confirmStopped advances the session epoch; persisted turn/dispatch rows
    // keep the epoch that owned the operation.
    const priorEpoch = session?.state === "released" ? session.ownership_epoch - 1 : session?.ownership_epoch;
    if (!turnId || !session || !inConversation(turn) || !taskId ||
        turn.task !== taskId || turn.input_seq !== message.seq || turn.generation !== session.generation ||
        !positive(priorEpoch) || turn.ownership_epoch !== priorEpoch ||
        (dispatch && (!sourceDispatch || sourceDispatch.session !== session.id ||
          sourceDispatch.generation !== session.generation || sourceDispatch.epoch !== priorEpoch ||
          launch?.enrollment !== enrollment.id || launch?.owner !== session.runtime_owner ||
          session.runtime_owner !== enrollment.owner))) {
      issue("turn_join_conflict", messageId);
      continue;
    }
    matchedTurns.add(turnId);
    const turnState = ["prepared", "submitting", "accepted", "completed", "failed", "interrupted", "uncertain"].includes(turn.status)
      ? turn.status : "unknown";
    if (!["completed", "failed", "interrupted"].includes(turnState) || turn.writer_held !== 0)
      issue("turn_unresolved", turnId);
    const accepted = sessionReceipts.get(keyOf(turn.session, turn.accept_receipt));
    const terminal = sessionReceipts.get(keyOf(turn.session, turn.terminal_receipt));
    const acceptReceiptId = accepted?.turn_id === turnId && accepted.kind === "accepted" ? id(accepted.receipt) : null;
    const terminalReceiptId = terminal?.turn_id === turnId && terminal.kind === turnState ? id(terminal.receipt) : null;
    if (!id(turn.provider_turn) || !id(turn.submission_id) || !acceptReceiptId || !terminalReceiptId)
      issue("turn_receipt_unresolved", turnId);
    turns.push({
      turnId, messageId, taskId, sessionId: session.id, generation: turn.generation,
      state: turnState, submissionId: id(turn.submission_id), providerTurnId: id(turn.provider_turn),
      acceptReceiptId, terminalReceiptId,
    });
    const outbox = outboxByTurn.get(turnId);
    if (!outbox && turn.status !== "completed") continue;
    if (!outbox || !inConversation(outbox) || !id(outbox.id) || !resultByTurn.get(turnId) ||
        outbox.logical_key !== `managed-turn:${turnId}:final` ||
        outbox.status !== "pending" || !outboxTargetMatches(outbox, scope, conversationId)) {
      issue("outbox_mapping_missing", turnId);
      continue;
    }
    matchedOutboxes.add(outbox.id);
    const delivery = deliveries.get(outbox.id);
    if (delivery && delivery.state !== "sent") issue("delivery_unresolved", outbox.id);
    if (!delivery || delivery.logical_key !== outbox.logical_key || !sourceDispatch ||
        delivery.dispatch !== sourceDispatch.id || delivery.runtime_owner !== session.runtime_owner || !validTarget ||
        delivery.target_digest !== validTarget.targetDigest || delivery.endpoint_id !== validTarget.endpointId) {
      issue("delivery_join_conflict", outbox.id);
      continue;
    }
    const sent = delivery.state === "sent" && receiptMatches(delivery, validTarget);
    if (!sent) issue("delivery_unresolved", outbox.id);
    if ((stateHoldsCapacity(delivery.state) !== heldOutboxes.has(outbox.id)))
      issue("delivery_capacity_conflict", outbox.id);
    const state = ["pending", "sending", "sent", "uncertain"].includes(delivery.state)
      ? delivery.state : "unknown";
    receipts.push({ turnId, providerTurnId: id(turn.provider_turn), outboxId: outbox.id,
      logicalKey: id(outbox.logical_key), endpointId: validTarget.endpointId,
      targetDigest: validTarget.targetDigest, state: state === "sent" && !sent ? "unknown" : state,
      attemptId: id(delivery.attempt_id), receiptId: sent ? delivery.receipt_id : null,
      externalMessageId: sent ? delivery.external_message_id : null });
  }

  for (const sourceKey of new Set([...inbound.keys(), ...legacyDeliveries.keys()])) {
    if (!sourceKeys.has(sourceKey)) issue("source_mapping_missing", sourceKey);
  }
  for (const [sourceKey, source] of coreSources) {
    if (!source || (source.state === "admitted" && !sourceKeys.has(sourceKey)))
      issue("source_mapping_missing", sourceKey);
  }
  for (const dispatch of localDispatches) {
    if (!matchedDispatches.has(dispatch.id)) issue("dispatch_mapping_missing");
  }
  for (const turn of rows.managed_turns.filter(inConversation)) {
    if (!matchedTurns.has(turn.id)) issue("turn_join_conflict");
  }
  for (const outbox of rows.managed_outbox.filter(inConversation)) {
    if (!matchedOutboxes.has(outbox.id)) issue("outbox_join_conflict", id(outbox.id));
  }
  for (const session of sessions) {
    const sessionId = id(session.id);
    const contract = sessionReceipts.get(keyOf(session.id, session.contract_receipt));
    const stop = sessionReceipts.get(keyOf(session.id, session.stop_receipt));
    if (!sessionId || !id(session.provider_session) || !id(session.provider) ||
        !positive(session.generation) || !positive(session.ownership_epoch) ||
        !id(session.contract_version) || contract?.turn_id !== sessionId || contract?.kind !== "contract")
      issue("session_receipt_unresolved", sessionId);
    if (session.state !== "released" || stop?.turn_id !== sessionId || stop?.kind !== "physical-stop")
      issue("session_unresolved", sessionId);
  }
  for (const launch of launchRows) {
    if (launch.state !== "stopped" || !id(launch.stop_receipt) ||
        reserved.has(launch.id) || processUnknown.has(launch.id))
      issue("launch_unresolved", id(launch.id));
  }
  return {
    conversationId, sources, tasks, turns, receipts, core: selected,
    activation: activationId ? {
      activationId,
      enrollmentId: id(enrollmentIndex.get(activation.enrollmentId)?.id),
      sourceDispositions: activation.sources.filter((source) => id(source?.sourceKey)).map((source) => ({
        sourceKey: source.sourceKey, eventId: id(source.eventId),
        route: ["managed", "legacy"].includes(source.route) ? source.route : "unknown",
        state: ["admitted", "pending", "blocked", "unknown"].includes(source.state) ? source.state : "unknown",
      })),
    } : null,
    launches: launchRows.map((row) => ({
      launchId: id(row.id), enrollmentId: id(row.enrollment), stopReceiptId: id(row.stop_receipt),
      state: ["active", "orphaned", "stopped"].includes(row.state) ? row.state : "unknown",
    })),

    sessions: sessions.map((row) => ({
      sessionId: id(row.id), providerSessionId: id(row.provider_session), generation: row.generation,
      ownershipEpoch: row.ownership_epoch, contractVersion: id(row.contract_version),
      contractReceiptId: id(row.contract_receipt), stopReceiptId: id(row.stop_receipt),
    })) };
}

/**
 * Inspect explicitly selected, standalone offline copies. This reports stored
 * facts only. It cannot establish physical release or current operator authority.
 */
export function readManagedMigrationPreflight(input) {
  if (!shape(input, ["corePath", "sqlitePath", "scope", "maxRows"]))
    fail("invalid_preflight_input");
  const { corePath, sqlitePath, scope, maxRows } = input;
  const pathOK = (path) => typeof path === "string" && isAbsolute(path) &&
    normalize(path) === path && path.isWellFormed() && !path.includes("\0") && Buffer.byteLength(path) <= 4096;
  if (!pathOK(corePath) || !pathOK(sqlitePath) || corePath === sqlitePath ||
      !shape(scope, ["projectId", "channelId", "agentId"]) || !Object.values(scope).every(id) ||
      (!/^(private|group):.+$/su.test(scope.channelId) &&
        !([ownerPilotChannelId,ownerSuccessorChannelId,ownerRenewalChannelId].includes(scope.channelId) && scope.agentId === "owner")) || !positive(maxRows) || maxRows > MAX_ROWS)
    fail("invalid_preflight_input");

  if (typeof DatabaseSync.prototype.setAuthorizer !== "function") fail("sqlite_readonly_unavailable");

  const coreFile = openCopy(corePath);
  let sqliteFile;
  try {
    sqliteFile = openCopy(sqlitePath);
    if (coreFile.stat.dev === sqliteFile.stat.dev && coreFile.stat.ino === sqliteFile.stat.ino)
      fail("invalid_preflight_input");
    verifyNoSidecars(sqlitePath);
    const coreRead = readCopy(coreFile, true);
    const sqliteRead = readCopy(sqliteFile, false);
    verifyNamed(coreFile);
    verifyNoSidecars(sqlitePath);
    let report;
    try {
      checkHeader(sqliteFile, sqliteRead.header);
      const core = readCore(coreRead.bytes, maxRows);
      const { rows, ...ledger } = readLedger(sqliteFile, maxRows);
      const issues = new Map();
      const issue = (code, originalId = null) => issues.set(keyOf(code, originalId), { code, originalId });
      if (ledger.integrity !== "ok") issue("sqlite_integrity_failed");
      if (ledger.foreignKeys === "violations") issue("sqlite_foreign_keys_failed");
      const findings = rows ? inspectLedger(core, rows, scope, issue) : null;
      report = {
        scope: { projectId: scope.projectId, channelId: scope.channelId, agentId: scope.agentId },
        coreVersion: core.version, sqlite: ledger,
        ...(scope.agentId === "owner" ? { ownerCheckpoint: ownerCheckpoint(core, scope.projectId) } : {}),
        preflight: issues.size ? "blocked" : "no_observed_blockers",
        liveAuthority: "unverified", externalWriter: "unverified",
        ...findings, issues: [...issues.values()],
      };
      if (Buffer.byteLength(JSON.stringify(report)) > MAX_OUTPUT_BYTES)
        fail("output_budget_exceeded");
    } finally {
      verifyNoSidecars(sqlitePath);
      if (coreRead.digest !== readCopy(coreFile, false).digest ||
          sqliteRead.digest !== readCopy(sqliteFile, false).digest) fail("snapshot_changed");
      verifyNamed(coreFile);
      verifyNamed(sqliteFile);
      verifyNoSidecars(sqlitePath);
    }
    return report;
  } catch (error) {
    if (error instanceof PreflightError) throw error;
    fail("snapshot_unavailable");
  } finally {
    try { if (sqliteFile) closeSync(sqliteFile.fd); }
    finally { closeSync(coreFile.fd); }
  }
}
