import { inspectPredecessor, installSuccessorLinkSchema } from "./owner-pilot-successor-ledger.mjs";
import { renewalScopeDigest, renewalScopeFromOperation, independentApprovals, independentLoginRenewal, isIndependentApproval, ownerDepth, ownerFollowup, ownerApprovals, isOwnerChannel, ownerChannel, successorOperationId, matchesPilotChannel, ownerApproval, ownerPilotApprovalId } from "./managed-owner-pilot-contract.mjs";
import {
  managedSendTargetMetadata,
  persistManagedSendTarget,
} from "./managed-outbound-store.mjs";
// Trusted service storage only. Identity/approval/exit receipts are controller
// assertions, not authentication or proof of physical stop. No execution here.
// Reservations serialize one SQLite database only; cross-DB exclusion remains a
// live deployment gate requiring a shared reservation authority.
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
const fail = (code) => {
  throw Object.assign(new Error(`Managed executor store: ${code}`), {
    code,
    outcome: "not_submitted",
  });
};
function shape(o, keys) {
  if (
    !o ||
    Object.getPrototypeOf(o) !== Object.prototype ||
    Reflect.ownKeys(o).some(
      (k) =>
        !keys.includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(o, k), "value"),
    )
  )
    fail("invalid_arguments");
}
function id(v) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    !v.isWellFormed() ||
    v.includes("\0") ||
    Buffer.byteLength(v) > 512
  )
    fail("invalid_arguments");
  return v;
}
function positive(v) {
  if (!Number.isSafeInteger(v) || v < 1) fail("invalid_arguments");
  return v;
}
function workspace(v) {
  if (
    typeof v !== "string" ||
    !v.isWellFormed() ||
    v.includes("\0") ||
    !isAbsolute(v)
  )
    fail("workspace_denied");
  try {
    const p = realpathSync(v);
    if (!statSync(p).isDirectory()) fail("workspace_denied");
    return p;
  } catch {
    fail("workspace_denied");
  }
}
const json = JSON.stringify;
const inputDigest = (value) => createHash("sha256").update(value).digest("hex");
// Process-local deny-only claims, shared by genuine handles to the same file.
// Not a host lease or restored auth. Canonical service ownership remains required.
const databaseIdentities = new WeakMap(),
  memoryClaims = new WeakMap();
const pathClaims = new Map(),
  inodeClaims = new Map();
let databaseClaimCount = 0;
const nativePrepare = DatabaseSync.prototype.prepare;
function databaseClaim(db, create = false) {
  let identity = databaseIdentities.get(db);
  if (!identity) {
    const file = Reflect.apply(nativePrepare, db, ["PRAGMA database_list"])
      .all()
      .find((r) => r.name === "main")?.file;
    if (file) {
      const path = realpathSync(file),
        stat = statSync(path);
      identity = { path, inode: `${stat.dev}:${stat.ino}` };
    } else identity = { memory: true };
    databaseIdentities.set(db, identity);
  }
  const byPath = identity.memory ? undefined : pathClaims.get(identity.path);
  const byInode = identity.memory ? undefined : inodeClaims.get(identity.inode);
  if (byPath && byInode && byPath !== byInode) {
    byPath.broken = true;
    byInode.broken = true;
  }
  let claim = identity.memory ? memoryClaims.get(db) : (byPath ?? byInode);
  if (claim && !identity.memory && claim.inode !== identity.inode)
    claim.broken = true;
  if (!claim && create) {
    if (databaseClaimCount >= 64) fail("activation_unconfirmed");
    databaseClaimCount++;
    claim = { inode: identity.inode, scopes: new Map(), broken: false };
    if (identity.memory) memoryClaims.set(db, claim);
    else {
      pathClaims.set(identity.path, claim);
      inodeClaims.set(identity.inode, claim);
    }
  }
  return claim;
}
const audienceKey = (s) => json([s.projectId, s.channelId]);
// INTERNAL canonical storage only. No proof/permission is returned.
export function assertManagedGenericAdmissionAllowed(db, scope) {
  const claim = databaseClaim(db);
  if (claim?.broken) fail("activation_unconfirmed");
  if (claim?.scopes.has(audienceKey(scope))) fail("activation_claimed");
}
function currentCheck(check) {
  if (typeof check !== "function") fail("activation_unconfirmed");
  const value = check();
  if (value !== undefined) {
    try {
      Reflect.apply(Promise.prototype.then, value, [() => {}, () => {}]);
    } catch {}
    fail("activation_unconfirmed");
  }
}
export function migrateManagedExecutor(db) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS managed_enrollments (
 id TEXT PRIMARY KEY, conversation TEXT UNIQUE NOT NULL REFERENCES conversations(id), approval TEXT UNIQUE NOT NULL,
 owner TEXT NOT NULL, authorization_version INTEGER NOT NULL CHECK(authorization_version>0),
 workspace TEXT NOT NULL, profile TEXT NOT NULL, enabled_after INTEGER NOT NULL CHECK(enabled_after>=0));
 CREATE TABLE IF NOT EXISTS managed_launches (
 id TEXT PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES managed_enrollments(id), owner TEXT NOT NULL,
 workspace TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','orphaned','stopped')),code TEXT,stop_receipt TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS one_enrollment_launch ON managed_launches(enrollment) WHERE state!='stopped';
 CREATE TABLE IF NOT EXISTS managed_workspace_reservations (
 workspace TEXT PRIMARY KEY, launch TEXT UNIQUE NOT NULL REFERENCES managed_launches(id));
 CREATE TABLE IF NOT EXISTS managed_processes (
 launch TEXT NOT NULL REFERENCES managed_launches(id), process_key TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('probe','app-server')),
 pid INTEGER NOT NULL CHECK(pid>0), exit_receipt TEXT, PRIMARY KEY(launch,process_key));
 CREATE TABLE IF NOT EXISTS managed_dispatches (
 id TEXT PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES managed_enrollments(id),
 task TEXT UNIQUE NOT NULL REFERENCES tasks(id),message TEXT UNIQUE NOT NULL REFERENCES messages(id),
 source_key TEXT NOT NULL,input_json TEXT NOT NULL,launch TEXT REFERENCES managed_launches(id),
 session TEXT REFERENCES owned_sessions(id),generation INTEGER,epoch INTEGER,code TEXT,
 UNIQUE(enrollment,source_key));
 CREATE INDEX IF NOT EXISTS managed_dispatch_launch ON managed_dispatches(launch);
 CREATE TABLE IF NOT EXISTS managed_dispatch_targets (
 dispatch TEXT PRIMARY KEY REFERENCES managed_dispatches(id),target_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS managed_enrollment_lifecycle (
 enrollment TEXT PRIMARY KEY REFERENCES managed_enrollments(id),
 state TEXT NOT NULL CHECK(state IN ('disabled','revoked')),
 reason TEXT NOT NULL CHECK(reason IN ('disabled','revoked','shutdown')));
 PRAGMA user_version=4;
 `);
  // Fail inside the constructor's migration transaction on incompatible objects.
  db.prepare(
    "SELECT enrollment,state,reason FROM managed_enrollment_lifecycle LIMIT 0",
  ).all();
}
// One irreversible pre-write intent per original approval (enrollment.approval
// is UNIQUE). A NULL launch records an older enrollment with unknown login use.
const loginSchema = `CREATE TABLE managed_restricted_logins (
 enrollment TEXT NOT NULL PRIMARY KEY REFERENCES managed_enrollments(id),
 launch TEXT UNIQUE REFERENCES managed_launches(id))`;
export function migrateRestrictedLogins(db, priorVersion) {
  const object = db
    .prepare("SELECT sql FROM sqlite_schema WHERE name='managed_restricted_logins'")
    .get();
  if (priorVersion === 6) {
    if (object?.sql !== loginSchema) fail("schema_conflict");
  } else {
    if (object) fail("schema_conflict");
    db.exec(loginSchema);
    db.exec(`INSERT INTO managed_restricted_logins(enrollment)
      SELECT DISTINCT enrollment FROM managed_launches`);
  }
  db.exec("PRAGMA user_version=6");
}
export class ManagedExecutorStore {
  #db;
  #owner;
  #append;
  #conversation;
  #assertPhysicalLedger;
  #inspections = new WeakMap();
  constructor(db, identity, { append, conversation, assertPhysicalLedger }) {
    shape(identity, ["runtimeOwner"]);
    this.#owner = id(identity.runtimeOwner);
    this.#db = db;
    this.#append = append;
    this.#conversation = conversation;
    this.#assertPhysicalLedger = assertPhysicalLedger;
  }
  #tx(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.#db.exec("COMMIT");
      return r;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
  #enrollment(enrollmentId) {
    const r = this.#db
      .prepare("SELECT * FROM managed_enrollments WHERE id=?")
      .get(id(enrollmentId));
    if (!r) fail("enrollment_unknown");
    if (r.owner !== this.#owner) fail("owner_conflict");
    return r;
  }
  #enabled(e) {
    const state = this.#db
      .prepare(
        "SELECT state FROM managed_enrollment_lifecycle WHERE enrollment=?",
      )
      .get(e.id)?.state;
    if (state)
      fail(
        state === "revoked" ? "authorization_revoked" : "enrollment_disabled",
      );
  }
  getEnrollment(a) {
    shape(a, ["enrollmentId"]);
    const e = this.#enrollment(a.enrollmentId),
      c = this.#db
        .prepare("SELECT * FROM conversations WHERE id=?")
        .get(e.conversation),
      lifecycle = this.#db
        .prepare(
          "SELECT state,reason FROM managed_enrollment_lifecycle WHERE enrollment=?",
        )
        .get(e.id);
    return {
      enrollmentId: e.id,
      conversationId: c.id,
      scope: { projectId: c.project, channelId: c.channel, agentId: c.agent },
      approvalId: e.approval,
      authorizationVersion: e.authorization_version,
      workspacePath: e.workspace,
      providerProfileId: e.profile,
      enabledAfterSeq: e.enabled_after,
      launch: (() => {
        const l = this.#db
          .prepare(
            "SELECT id,state FROM managed_launches WHERE enrollment=? AND state!='stopped'",
          )
          .get(e.id);
        return l ? { launchId: l.id, state: l.state } : null;
      })(),
      state: lifecycle?.state ?? "enabled",
      ...(lifecycle ? { reason: lifecycle.reason } : {}),
    };
  }
  disableEnrollment(a) {
    shape(a, ["enrollmentId", "reason"]);
    if (!["disabled", "revoked", "shutdown"].includes(a.reason))
      fail("invalid_arguments");
    return this.#tx(() => {
      const e = this.#enrollment(a.enrollmentId);
      this.#db
        .prepare(
          `INSERT INTO managed_enrollment_lifecycle VALUES(?,?,?)
        ON CONFLICT(enrollment) DO UPDATE SET state=excluded.state,reason=excluded.reason
        WHERE managed_enrollment_lifecycle.state!='revoked'`,
        )
        .run(e.id, a.reason === "revoked" ? "revoked" : "disabled", a.reason);
      return this.getEnrollment({ enrollmentId: e.id });
    });
  }
  #launch(launchId) {
    const r = this.#db
      .prepare("SELECT * FROM managed_launches WHERE id=?")
      .get(id(launchId));
    if (!r) fail("launch_unknown");
    if (r.owner !== this.#owner) fail("owner_conflict");
    return r;
  }
  #dispatch(dispatchId) {
    const r = this.#db
      .prepare("SELECT * FROM managed_dispatches WHERE id=?")
      .get(id(dispatchId));
    if (!r) fail("dispatch_unknown");
    this.#enrollment(r.enrollment);
    return r;
  }
  #freshness(r) {
    const s = r.scope,
      db = this.#db;
    const count = (sql, ...args) => db.prepare(sql).get(...args).n;
    const channel = db
      .prepare("SELECT kind,main_agent FROM channels WHERE project=? AND id=?")
      .get(s.projectId, s.channelId);
    const counts = Object.freeze({
      messages: count(
        "SELECT count(*) n FROM messages WHERE project=? AND channel=?",
        s.projectId,
        s.channelId,
      ),
      tasks: count(
        "SELECT count(*) n FROM tasks t JOIN messages m ON m.id=t.message WHERE m.project=? AND m.channel=?",
        s.projectId,
        s.channelId,
      ),
      dispatches: count(
        "SELECT count(*) n FROM managed_dispatches d JOIN managed_enrollments e ON e.id=d.enrollment JOIN conversations c ON c.id=e.conversation WHERE c.project=? AND c.channel=?",
        s.projectId,
        s.channelId,
      ),
      enrollments: count(
        "SELECT count(*) n FROM managed_enrollments e JOIN conversations c ON c.id=e.conversation WHERE (c.project=? AND c.channel=?) OR e.approval=?",
        s.projectId,
        s.channelId,
        r.approvalId,
      ),
      sessions: count(
        "SELECT count(*) n FROM owned_sessions o JOIN conversations c ON c.id=o.conversation WHERE c.project=? AND c.channel=?",
        s.projectId,
        s.channelId,
      ),
      launches: count(
        "SELECT count(*) n FROM managed_launches l JOIN managed_enrollments e ON e.id=l.enrollment JOIN conversations c ON c.id=e.conversation WHERE (c.project=? AND c.channel=?) OR l.workspace=?",
        s.projectId,
        s.channelId,
        r.workspacePath,
      ),
      reservations: count(
        "SELECT count(*) n FROM managed_workspace_reservations WHERE workspace=?",
        r.workspacePath,
      ),
      processes: count(
        "SELECT count(*) n FROM managed_processes p JOIN managed_launches l ON l.id=p.launch WHERE l.workspace=?",
        r.workspacePath,
      ),
    });
    return Object.freeze({
      version: 1,
      scope: Object.freeze({ ...s }),
      workspacePath: r.workspacePath,
      counts,
      channel: channel ? Object.freeze({ ...channel }) : null,
      dataVersion: db.prepare("PRAGMA data_version").get().data_version,
      totalChanges: db.prepare("SELECT total_changes() n").get().n,
      sourceMaxSeq: db
        .prepare(
          "SELECT coalesce(max(seq),0) n FROM messages WHERE project=? AND channel=?",
        )
        .get(s.projectId, s.channelId).n,
    });
  }
  inspectManagedAudienceFreshness(a) {
    shape(a, [
      "activationId",
      "scope",
      "workspacePath",
      "approvalId",
      "approvalRevision",
      "authorizationVersion",
      "providerProfileId",
      "actorId",
      "target",
      "sendTarget",
    ]);
    shape(a.scope, ["projectId", "channelId", "agentId"]);
    shape(a.target, ["ownerId", "endpointId"]);
    const r = {
      activationId: id(a.activationId),
      scope: {
        projectId: id(a.scope.projectId),
        channelId: id(a.scope.channelId),
        agentId: id(a.scope.agentId),
      },
      workspacePath: workspace(a.workspacePath),
      approvalId: id(a.approvalId),
      approvalRevision: positive(a.approvalRevision),
      authorizationVersion: positive(a.authorizationVersion),
      providerProfileId: id(a.providerProfileId),
      actorId: id(a.actorId),
      target: {
        ownerId: id(a.target.ownerId),
        endpointId: id(a.target.endpointId),
      },
      sendTarget: managedSendTargetMetadata(a.sendTarget),
    };
    const t = r.sendTarget;
    if (
      r.actorId !== r.target.ownerId ||
      t.approvalId !== r.approvalId ||
      t.approvalRevision !== r.approvalRevision ||
      t.targetId !== r.scope.agentId ||
      !matchesPilotChannel(r.approvalId, r.scope, t.chatType, t.externalChatId)
    )
      fail("target_denied");
    const namespace = databaseClaim(this.#db, true),
      key = audienceKey(r.scope);
    if (
      namespace.broken ||
      namespace.scopes.has(key) ||
      namespace.scopes.size >= 64
    )
      fail("activation_unconfirmed");
    const record = {
      request: r,
      namespace,
      used: false,
      enrollment: null,
      sources: new Map(),
    };
    // A failed inspection retains the deny fence. It never revives legacy input.
    namespace.scopes.set(key, record);
    const snapshot = this.#tx(() => this.#freshness(r));
    record.snapshot = snapshot;
    const association = Object.freeze({});
    this.#inspections.set(association, record);
    return Object.freeze({ snapshot, association });
  }
  enrollFresh(association, check) {
    const record = this.#inspections.get(association);
    if (!record || record.used) fail("activation_unconfirmed");
    record.used = true;
    const r = record.request;
    const enrollment = this.#tx(() => {
      currentCheck(check);
      if (
        record.namespace.broken ||
        record.namespace.scopes.get(audienceKey(r.scope)) !== record ||
        workspace(r.workspacePath) !== r.workspacePath
      )
        fail("activation_unconfirmed");
      const snapshot = this.#freshness(r);
      if (!isDeepStrictEqual(snapshot, record.snapshot))
        fail("activation_unconfirmed");
      const expectedHistory = {};
      if (ownerFollowup(r.approvalId)) {
        // Only the single attested stopped launch with its two exited processes
        // may already have used this workspace. Other audiences remain fresh.
        const predecessor = inspectPredecessor(this.#db, r.scope.projectId,r.approvalId);
        if (predecessor.workspace !== r.workspacePath) fail("workspace_denied");
        expectedHistory.launches = ownerDepth(r.approvalId);
        expectedHistory.processes = 2 * expectedHistory.launches;
      }
      if (
        !snapshot.channel ||
        snapshot.channel.kind !==
          (r.sendTarget.chatType === "group" ? "group" : "private") ||
        Object.entries(snapshot.counts).some(([key,n]) => n !== (expectedHistory[key] ?? 0))
      )
        fail("activation_nonfresh");
      return this.#enroll(
        {
          scope: r.scope,
          approvalId: r.approvalId,
          authorizationVersion: r.authorizationVersion,
          workspacePath: r.workspacePath,
          providerProfileId: r.providerProfileId,
        },
        record,
      );
    });
    record.enrollment = Object.freeze({ ...enrollment });
    return enrollment;
  }
  enroll(a) {
    return this.#enroll(a);
  }
  #enroll(a, privateClaim) {
    shape(a, [
      "scope",
      "approvalId",
      "authorizationVersion",
      "workspacePath",
      "providerProfileId",
    ]);
    shape(a.scope, ["projectId", "channelId", "agentId"]);
    const scope = {
        projectId: id(a.scope.projectId),
        channelId: id(a.scope.channelId),
        agentId: id(a.scope.agentId),
      },
      approval = id(a.approvalId),
      version = positive(a.authorizationVersion),
      path = workspace(a.workspacePath),
      profile = id(a.providerProfileId);
    if (!privateClaim && (ownerApproval(approval) || isOwnerChannel(scope.channelId)))
      fail("target_denied");
    const write = () => {
      if (!privateClaim) assertManagedGenericAdmissionAllowed(this.#db, scope);
      const c = this.#conversation(scope);
      if (ownerFollowup(approval)) {
        this.#assertPhysicalLedger();
        const old = inspectPredecessor(this.#db,scope.projectId,approval);
        if (!privateClaim || old.workspace !== path || old.profile !== profile ||
            scope.channelId !== ownerChannel(approval) || scope.agentId !== "owner") fail("target_denied");
      }
      const prior = this.#db
        .prepare(
          "SELECT * FROM managed_enrollments WHERE conversation=? OR approval=?",
        )
        .all(c.id, approval);
      if (prior.length) {
        const r = prior[0];
        if (r.owner !== this.#owner) fail("owner_conflict");
        this.#enabled(r);
        if (
          prior.length !== 1 ||
          r.conversation !== c.id ||
          r.approval !== approval ||
          r.authorization_version !== version ||
          r.workspace !== path ||
          r.profile !== profile
        )
          fail("enrollment_conflict");
        return {
          enrollmentId: r.id,
          conversationId: c.id,
          enabledAfterSeq: r.enabled_after,
        };
      }
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM messages WHERE conversation=? UNION ALL SELECT 1 FROM owned_sessions WHERE conversation=? LIMIT 1",
          )
          .get(c.id, c.id)
      )
        fail("existing_conversation");
      const enabledAfterSeq = this.#db
          .prepare("SELECT coalesce(max(seq),0) n FROM messages")
          .get().n,
        enrollmentId = randomUUID();
      this.#db
        .prepare("INSERT INTO managed_enrollments VALUES(?,?,?,?,?,?,?,?)")
        .run(
          enrollmentId,
          c.id,
          approval,
          this.#owner,
          version,
          path,
          profile,
          enabledAfterSeq,
        );
      return { enrollmentId, conversationId: c.id, enabledAfterSeq };
    };
    return privateClaim ? write() : this.#tx(write);
  }
  admit(a) {
    return this.#admit(a);
  }
  admitPilot(a, association, check) {
    const record = this.#inspections.get(association);
    if (!record?.enrollment) fail("activation_unconfirmed");
    return this.#admit(a, record, check);
  }
  // READ ONLY. A retained intent + current original association is mandatory;
  // neither null nor the three canonical IDs issues admission/submission.
  lookupPilotDispatch(a, association, check) {
    const pilot = this.#inspections.get(association);
    if (!pilot?.enrollment) fail("activation_unconfirmed");
    shape(a, ["sourceKey"]);
    const sourceKey = id(a.sourceKey),
      intent = pilot.sources.get(sourceKey);
    if (!intent) fail("activation_unconfirmed");
    if (this.#db.isTransaction !== false) fail("activation_unconfirmed");
    currentCheck(check);
    if (this.#db.isTransaction !== false) fail("activation_unconfirmed");
    const r = pilot.request;
    if (
      pilot.namespace.broken ||
      pilot.namespace.scopes.get(audienceKey(r.scope)) !== pilot
    )
      fail("activation_unconfirmed");
    // One SQLite read snapshot, no transaction/write/admit/COUNT or provider.
    const row = this.#db
      .prepare(
        `SELECT e.id enrollment,e.owner,e.approval,e.authorization_version,e.workspace,e.profile,
      c.id conversation,c.project,c.channel,c.agent,life.state lifecycle,
      d.id dispatch,d.input_json,d.message,d.task,d.source_key dispatch_source,
      m.id canonical_message,m.conversation message_conversation,m.project message_project,m.channel message_channel,m.agent message_agent,m.actor,m.body,m.source_key message_source,
      t.id canonical_task,t.message task_message,rt.target_json router_target,st.target_json send_target,st.target_digest
      FROM managed_enrollments e JOIN conversations c ON c.id=e.conversation
      LEFT JOIN managed_enrollment_lifecycle life ON life.enrollment=e.id
      LEFT JOIN managed_dispatches d ON d.enrollment=e.id AND d.source_key=?
      LEFT JOIN messages m ON m.id=d.message LEFT JOIN tasks t ON t.id=d.task
      LEFT JOIN managed_dispatch_targets rt ON rt.dispatch=d.id LEFT JOIN managed_send_targets st ON st.dispatch=d.id
      WHERE e.id=?`,
      )
      .get(sourceKey, pilot.enrollment.enrollmentId);
    if (
      !row ||
      row.owner !== this.#owner ||
      row.approval !== r.approvalId ||
      row.authorization_version !== r.authorizationVersion ||
      row.workspace !== r.workspacePath ||
      row.profile !== r.providerProfileId ||
      row.conversation !== pilot.enrollment.conversationId ||
      !isDeepStrictEqual(
        { projectId: row.project, channelId: row.channel, agentId: row.agent },
        r.scope,
      )
    )
      fail("activation_unconfirmed");
    if (row.lifecycle)
      fail(
        row.lifecycle === "revoked"
          ? "authorization_revoked"
          : "enrollment_disabled",
      );
    if (row.dispatch === null) return null;
    const original = JSON.parse(intent.snapshot);
    const expectedTarget = {
      version: 1,
      projectId: r.scope.projectId,
      channelId: r.scope.channelId,
      agentId: r.scope.agentId,
      conversationId: row.conversation,
      ownerId: r.target.ownerId,
      endpointId: r.target.endpointId,
      actorId: r.actorId,
      sourceKey,
      authorizationVersion: r.authorizationVersion,
      ...r.sendTarget,
    };
    const targetJSON = json(expectedTarget),
      targetDigest = inputDigest(targetJSON);
    if (
      row.input_json !== intent.snapshot ||
      inputDigest(row.input_json) !== intent.digest ||
      row.dispatch_source !== sourceKey ||
      row.canonical_message !== row.message ||
      row.message_conversation !== row.conversation ||
      row.message_project !== r.scope.projectId ||
      row.message_channel !== r.scope.channelId ||
      row.message_agent !== r.scope.agentId ||
      row.actor !== original.actorId ||
      row.body !== original.body ||
      row.message_source !== sourceKey ||
      row.canonical_task !== row.task ||
      row.task_message !== row.message ||
      row.router_target !== json(original.target) ||
      row.send_target !== targetJSON ||
      row.target_digest !== targetDigest
    )
      fail("admission_conflict");
    return Object.freeze({
      dispatchId: id(row.dispatch),
      messageId: id(row.message),
      taskId: id(row.task),
    });
  }
  #admit(a, pilot, check) {
    shape(a, [
      "enrollmentId",
      "authorizationVersion",
      "sourceKey",
      "actorId",
      "body",
      "references",
      "target",
      "sendTarget",
    ]);
    const enrollmentId = id(a.enrollmentId);
    positive(a.authorizationVersion);
    id(a.sourceKey);
    id(a.actorId);
    shape(a.target, ["ownerId", "endpointId"]);
    const target = {
      ownerId: id(a.target.ownerId),
      endpointId: id(a.target.endpointId),
    };
    if (
      typeof a.body !== "string" ||
      !a.body.trim() ||
      !a.body.isWellFormed() ||
      a.body.includes("\0") ||
      Buffer.byteLength(a.body) > 200000 ||
      !Array.isArray(a.references) ||
      a.references.length > 32
    )
      fail("invalid_arguments");
    const seen = new Set();
    const references = Array.from(a.references, (r) => {
      shape(r, [
        "messageId",
        "version",
        "authorizationId",
        "authorizationVersion",
      ]);
      id(r.messageId);
      id(r.authorizationId);
      positive(r.authorizationVersion);
      if (r.version !== 1 || seen.has(r.messageId)) fail("invalid_arguments");
      seen.add(r.messageId);
      return {
        messageId: r.messageId,
        version: 1,
        authorizationId: r.authorizationId,
        authorizationVersion: r.authorizationVersion,
      };
    });
    const sendTarget =
      a.sendTarget === undefined
        ? undefined
        : managedSendTargetMetadata(a.sendTarget);
    const snapshot = json({
      ...(sendTarget ? { sendTarget } : {}),
      authorizationVersion: a.authorizationVersion,
      sourceKey: a.sourceKey,
      actorId: a.actorId,
      body: a.body,
      references,
      target,
    });
    const captured = JSON.parse(snapshot);
    return this.#tx(() => {
      const e = this.#enrollment(enrollmentId);
      if (!pilot && ownerApproval(e.approval)) fail("target_denied");
      this.#enabled(e);
      const c = this.#db
        .prepare(
          "SELECT c.*,ch.main_agent,ch.kind FROM conversations c JOIN channels ch ON ch.project=c.project AND ch.id=c.channel WHERE c.id=?",
        )
        .get(e.conversation);
      const scope = {
        projectId: c.project,
        channelId: c.channel,
        agentId: c.agent,
      };
      if (!pilot) assertManagedGenericAdmissionAllowed(this.#db, scope);
      else {
        const r = pilot.request;
        currentCheck(check);
        if (
          pilot.namespace.broken ||
          pilot.namespace.scopes.get(audienceKey(r.scope)) !== pilot ||
          pilot.enrollment.enrollmentId !== e.id ||
          e.approval !== r.approvalId ||
          e.authorization_version !== r.authorizationVersion ||
          e.workspace !== r.workspacePath ||
          e.profile !== r.providerProfileId ||
          !isDeepStrictEqual(scope, r.scope) ||
          captured.actorId !== r.actorId ||
          !isDeepStrictEqual(target, r.target) ||
          !sendTarget ||
          !isDeepStrictEqual(sendTarget, r.sendTarget)
        )
          fail("target_denied");
      }
      if (e.authorization_version !== captured.authorizationVersion)
        fail("authorization_changed");
      if (pilot) {
        const old = pilot.sources.get(captured.sourceKey);
        if (old && old.snapshot !== snapshot) fail("admission_conflict");
        if (!old) {
          if (pilot.sources.size >= 2) fail("dispatch_budget");
          pilot.sources.set(
            captured.sourceKey,
            Object.freeze({ snapshot, digest: inputDigest(snapshot) }),
          );
        }
      }
      const old = this.#db
        .prepare(
          "SELECT * FROM managed_dispatches WHERE enrollment=? AND source_key=?",
        )
        .get(e.id, captured.sourceKey);
      if (old) {
        if (old.input_json !== snapshot) fail("admission_conflict");
        return {
          dispatchId: old.id,
          messageId: old.message,
          taskId: old.task,
          duplicate: true,
        };
      }
      if (
        pilot &&
        this.#db
          .prepare(
            "SELECT count(*) n FROM managed_dispatches d JOIN managed_enrollments e ON e.id=d.enrollment WHERE e.approval=?",
          )
          .get(e.approval).n >= 2
      )
        fail("dispatch_budget");
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM messages WHERE project=? AND channel=? AND source_key=?",
          )
          .get(c.project, c.channel, captured.sourceKey)
      )
        fail("existing_journal_task");
      for (const r of references) {
        const row = this.#db
          .prepare("SELECT conversation FROM messages WHERE id=?")
          .get(r.messageId);
        if (!row || row.conversation !== c.id) fail("reference_denied");
      }
      const record = this.#append(
        { projectId: c.project, channelId: c.channel, agentId: c.main_agent },
        {
          sourceKey: captured.sourceKey,
          targetAgentId: c.agent,
          actorId: captured.actorId,
          body: captured.body,
        },
      );
      if (
        record.duplicate ||
        this.#db
          .prepare("SELECT seq FROM messages WHERE id=?")
          .get(record.messageId).seq <= e.enabled_after
      )
        fail("existing_journal_task");
      let predecessor;
      const successorFirst =
        ownerFollowup(e.approval) &&
        !this.#db
          .prepare("SELECT 1 FROM managed_dispatches WHERE enrollment=? LIMIT 1")
          .get(e.id);
      if (ownerFollowup(e.approval)) this.#assertPhysicalLedger();
      if (isIndependentApproval(e.approval) && !successorFirst && this.#db.prepare(
        "SELECT 1 FROM messages WHERE project=? AND source_key=? AND id<>? LIMIT 1"
      ).get(c.project,captured.sourceKey,record.messageId)) fail("admission_conflict");
      if (successorFirst) {
        predecessor = inspectPredecessor(this.#db, c.project,e.approval);
        const expiresAt = Number(pilot.request.activationId.split(".")[1]);
        if (
          !Number.isSafeInteger(expiresAt) ||
          expiresAt <= Date.now() ||
          expiresAt > Date.now() + 120000 ||
          this.#db
            .prepare(
              "SELECT count(*) AS n FROM messages WHERE project=? AND source_key=?",
            )
            .get(c.project, captured.sourceKey).n !== 1 ||
          captured.sourceKey === predecessor.sourceKey ||
          captured.actorId !== predecessor.ownerId ||
          captured.target.ownerId !== predecessor.ownerId ||
          captured.target.endpointId !== predecessor.appId ||
          sendTarget.externalChatId !== predecessor.chatId ||
          sendTarget.appId !== predecessor.appId ||
          sendTarget.bindingRevision !== predecessor.bindingRevision ||
          pilot.request.activationId !==
            successorOperationId(
              predecessor.predecessor,
              captured.sourceKey,
              captured.body,
              expiresAt,e.approval,
              e.approval === independentLoginRenewal ? renewalScopeFromOperation(pilot.request.activationId) : undefined,
            ) ||
          this.#db
            .prepare(
              "SELECT count(*) AS n FROM managed_dispatches WHERE enrollment IN (?,?)",
            )
            .get(e.id, predecessor.enrollmentId).n !== 1
        )
          fail("admission_conflict");
      }
      const dispatchId = randomUUID();
      this.#db
        .prepare(
          "INSERT INTO managed_dispatches(id,enrollment,task,message,source_key,input_json) VALUES(?,?,?,?,?,?)",
        )
        .run(
          dispatchId,
          e.id,
          record.taskId,
          record.messageId,
          captured.sourceKey,
          snapshot,
        );
      this.#db
        .prepare("INSERT INTO managed_dispatch_targets VALUES(?,?)")
        .run(dispatchId, json(target));
      if (sendTarget)
        persistManagedSendTarget(this.#db, {
          dispatchId,
          conversation: c,
          target,
          actorId: captured.actorId,
          sourceKey: captured.sourceKey,
          authorizationVersion: captured.authorizationVersion,
          sendTarget,
          approvalId: e.approval,
        });
      if (predecessor) {
        installSuccessorLinkSchema(this.#db);
        this.#db.prepare("INSERT INTO managed_owner_successor_operations VALUES(?,?,?,?,?,?)")
          .run(pilot.request.activationId,predecessor.dispatchId,dispatchId,predecessor.predecessor,ownerPilotApprovalId,captured.sourceKey);
      }
      return { dispatchId, ...record };
    });
  }
  getDispatch(a) {
    shape(a, ["dispatchId"]);
    const d = this.#dispatch(a.dispatchId),
      e = this.#enrollment(d.enrollment),
      c = this.#db
        .prepare("SELECT * FROM conversations WHERE id=?")
        .get(e.conversation),
      input = JSON.parse(d.input_json);
    return {
      dispatchId: d.id,
      enrollmentId: e.id,
      conversationId: c.id,
      scope: { projectId: c.project, channelId: c.channel, agentId: c.agent },
      messageId: d.message,
      taskId: d.task,
      turnId:
        this.#db
          .prepare("SELECT id FROM managed_turns WHERE task=?")
          .get(d.task)?.id ?? null,
      ...input,
      target: JSON.parse(
        this.#db
          .prepare(
            "SELECT target_json FROM managed_dispatch_targets WHERE dispatch=?",
          )
          .get(d.id).target_json,
      ),
      launchId: d.launch,
      session: d.session
        ? {
            sessionId: d.session,
            generation: d.generation,
            ownershipEpoch: d.epoch,
          }
        : null,
      code: d.code,
    };
  }
  reserveLaunch(a) {
    shape(a, ["enrollmentId", "launchId"]);
    id(a.launchId);
    return this.#tx(() => {
      const e = this.#enrollment(a.enrollmentId);
      this.#enabled(e);
      if (workspace(e.workspace) !== e.workspace) fail("workspace_denied");
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM managed_workspace_reservations WHERE workspace=?",
          )
          .get(e.workspace)
      )
        fail("workspace_busy");
      if (
        this.#db
          .prepare("SELECT 1 FROM managed_launches WHERE id=?")
          .get(a.launchId)
      )
        fail("launch_conflict");
      this.#db
        .prepare(
          "INSERT INTO managed_launches(id,enrollment,owner,workspace,state) VALUES(?,?,?,?,'active')",
        )
        .run(a.launchId, e.id, this.#owner, e.workspace);
      this.#db
        .prepare("INSERT INTO managed_workspace_reservations VALUES(?,?)")
        .run(e.workspace, a.launchId);
      return { launchId: a.launchId, workspacePath: e.workspace };
    });
  }
  reserveRestrictedLogin(a, accountWitness) {
    shape(a, ["enrollmentId", "launchId"]);
    return this.#tx(() => {
      const enrollment = this.#enrollment(a.enrollmentId);
      const launch = this.#launch(a.launchId);
      this.#enabled(enrollment);
      if (launch.enrollment !== enrollment.id || launch.state !== "active")
        fail("launch_conflict");
      const activeChild = this.#db.prepare(`
        SELECT 1 FROM managed_processes WHERE launch=? AND role='app-server' AND exit_receipt IS NULL
      `).get(launch.id);
      if (!activeChild) fail("launch_conflict");
      if (ownerFollowup(enrollment.approval)) {
        this.#assertPhysicalLedger();
        const link = this.#db.prepare(`SELECT o.operation,o.predecessor,o.evidence,c.project FROM managed_owner_successor_operations o
          JOIN managed_dispatches d ON d.id=o.successor
          JOIN managed_enrollments e ON e.id=d.enrollment JOIN conversations c ON c.id=e.conversation
          WHERE d.enrollment=? AND o.original_approval=? AND o.owner_source=d.source_key`)
          .get(enrollment.id,ownerPilotApprovalId);
        if (!link) fail("activation_unconfirmed");
        if (enrollment.approval === independentLoginRenewal) {
          const prior = inspectPredecessor(this.#db,link.project,enrollment.approval,{observing:true});
          if (link.predecessor !== prior.dispatchId || link.evidence !== prior.predecessor) fail("activation_unconfirmed");
          const scope = renewalScopeFromOperation(link.operation);
          if (!accountWitness || scope.digest !== renewalScopeDigest(scope.nonce,link.project,prior.predecessor,accountWitness))
            fail("activation_unconfirmed");
        }
      }
      const approvals = isIndependentApproval(enrollment.approval) ? independentApprovals : ownerApprovals;
      if (approvals.includes(enrollment.approval)) {
        const index = approvals.indexOf(enrollment.approval);
        const intents = this.#db.prepare(`SELECT e.approval, l.launch FROM managed_restricted_logins l
          JOIN managed_enrollments e ON e.id=l.enrollment WHERE e.approval IN (${approvals.map(()=>"?")})`)
          .all(...approvals);
        const prior = new Set(intents.filter(row=>row.launch).map(row=>row.approval));
        const expected = approvals.slice(isIndependentApproval(enrollment.approval) ? 0 : 1,index);
        if (intents.length !== expected.length || expected.some(id=>!prior.has(id))) fail("login_budget");
      }
      const reserved = this.#db.prepare(`
        INSERT INTO managed_restricted_logins(enrollment,launch) VALUES(?,?)
        ON CONFLICT(enrollment) DO NOTHING
      `).run(enrollment.id, launch.id);
      if (reserved.changes !== 1) fail("login_budget");
    });
  }
  recordProcess(a) {
    shape(a, ["launchId", "processKey", "role", "pid"]);
    id(a.processKey);
    positive(a.pid);
    if (!["probe", "app-server"].includes(a.role)) fail("invalid_arguments");
    return this.#tx(() => {
      const l = this.#launch(a.launchId);
      if (l.state !== "active") fail("launch_conflict");
      const old = this.#db
        .prepare(
          "SELECT * FROM managed_processes WHERE launch=? AND process_key=?",
        )
        .get(l.id, a.processKey);
      if (old) {
        if (old.role !== a.role || old.pid !== a.pid || old.exit_receipt)
          fail("process_conflict");
        return;
      }
      this.#db
        .prepare(
          "INSERT INTO managed_processes(launch,process_key,role,pid) VALUES(?,?,?,?)",
        )
        .run(l.id, a.processKey, a.role, a.pid);
    });
  }
  recordExit(a) {
    shape(a, ["launchId", "processKey", "receiptId"]);
    id(a.processKey);
    id(a.receiptId);
    return this.#tx(() => {
      const l = this.#launch(a.launchId),
        p = this.#db
          .prepare(
            "SELECT * FROM managed_processes WHERE launch=? AND process_key=?",
          )
          .get(l.id, a.processKey);
      if (!p || (p.exit_receipt && p.exit_receipt !== a.receiptId))
        fail("process_conflict");
      this.#db
        .prepare(
          "UPDATE managed_processes SET exit_receipt=? WHERE launch=? AND process_key=?",
        )
        .run(a.receiptId, l.id, a.processKey);
    });
  }
  markOrphan(a) {
    shape(a, ["launchId", "code"]);
    id(a.code);
    return this.#tx(() => {
      const l = this.#launch(a.launchId);
      if (l.state === "stopped") fail("launch_conflict");
      this.#db
        .prepare(
          "UPDATE managed_launches SET state='orphaned',code=coalesce(code,?) WHERE id=?",
        )
        .run(a.code, l.id);
    });
  }
  releaseLaunch(a) {
    shape(a, ["launchId", "receiptId"]);
    id(a.receiptId);
    return this.#tx(() => {
      const l = this.#launch(a.launchId);
      if (l.state === "stopped") {
        if (l.stop_receipt !== a.receiptId) fail("receipt_conflict");
        return;
      }
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM managed_processes WHERE launch=? AND exit_receipt IS NULL",
          )
          .get(l.id)
      )
        fail("process_unsettled");
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM managed_enrollments e JOIN owned_sessions s ON s.conversation=e.conversation WHERE e.id=? AND s.state='active'",
          )
          .get(l.enrollment)
      )
        fail("session_unsettled");
      this.#db
        .prepare(
          "UPDATE managed_launches SET state='stopped',stop_receipt=? WHERE id=?",
        )
        .run(a.receiptId, l.id);
      const r = this.#db
        .prepare(
          "DELETE FROM managed_workspace_reservations WHERE workspace=? AND launch=?",
        )
        .run(l.workspace, l.id);
      if (r.changes !== 1) fail("reservation_conflict");
    });
  }
  bindSession(a) {
    shape(a, [
      "dispatchId",
      "launchId",
      "sessionId",
      "generation",
      "ownershipEpoch",
    ]);
    id(a.sessionId);
    positive(a.generation);
    positive(a.ownershipEpoch);
    return this.#tx(() => {
      const d = this.#dispatch(a.dispatchId),
        l = this.#launch(a.launchId),
        e = this.#enrollment(d.enrollment);
      if (l.enrollment !== e.id || l.state !== "active")
        fail("launch_conflict");
      const s = this.#db
        .prepare("SELECT * FROM owned_sessions WHERE id=?")
        .get(a.sessionId);
      if (
        !s ||
        s.conversation !== e.conversation ||
        s.runtime_owner !== this.#owner ||
        s.generation !== a.generation ||
        s.ownership_epoch !== a.ownershipEpoch ||
        s.state !== "active"
      )
        fail("session_conflict");
      if (
        d.session &&
        (d.session !== a.sessionId ||
          d.launch !== a.launchId ||
          d.generation !== a.generation ||
          d.epoch !== a.ownershipEpoch)
      )
        fail("session_conflict");
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM managed_dispatches WHERE session=? AND launch!=?",
          )
          .get(a.sessionId, l.id)
      )
        fail("session_conflict");
      this.#db
        .prepare(
          "UPDATE managed_dispatches SET launch=?,session=?,generation=?,epoch=? WHERE id=?",
        )
        .run(l.id, s.id, a.generation, a.ownershipEpoch, d.id);
    });
  }
  blockDispatch(a) {
    shape(a, ["dispatchId", "code"]);
    id(a.code);
    return this.#tx(() => {
      const d = this.#dispatch(a.dispatchId);
      this.#db
        .prepare(
          "UPDATE managed_dispatches SET code=coalesce(code,?) WHERE id=?",
        )
        .run(a.code, d.id);
    });
  }
}
