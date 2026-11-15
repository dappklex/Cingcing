import {
  managedSendTargetMetadata,
  persistManagedSendTarget,
} from "./managed-outbound-store.mjs";
// Trusted service storage only. Identity/approval/exit receipts are controller
// assertions, not authentication or proof of physical stop. No execution here.
// Reservations serialize one SQLite database only; cross-DB exclusion remains a
// live deployment gate requiring a shared reservation authority.
import { randomUUID } from "node:crypto";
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
export class ManagedExecutorStore {
  #db;
  #owner;
  #append;
  #conversation;
  constructor(db, identity, { append, conversation }) {
    shape(identity, ["runtimeOwner"]);
    this.#owner = id(identity.runtimeOwner);
    this.#db = db;
    this.#append = append;
    this.#conversation = conversation;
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
  enroll(a) {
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
    return this.#tx(() => {
      const c = this.#conversation(scope);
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
    });
  }
  admit(a) {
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
    id(a.enrollmentId);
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
    return this.#tx(() => {
      const e = this.#enrollment(a.enrollmentId);
      this.#enabled(e);
      if (e.authorization_version !== a.authorizationVersion)
        fail("authorization_changed");
      const old = this.#db
        .prepare(
          "SELECT * FROM managed_dispatches WHERE enrollment=? AND source_key=?",
        )
        .get(e.id, a.sourceKey);
      if (old) {
        if (old.input_json !== snapshot) fail("admission_conflict");
        return {
          dispatchId: old.id,
          messageId: old.message,
          taskId: old.task,
          duplicate: true,
        };
      }
      const c = this.#db
        .prepare(
          "SELECT c.*,ch.main_agent,ch.kind FROM conversations c JOIN channels ch ON ch.project=c.project AND ch.id=c.channel WHERE c.id=?",
        )
        .get(e.conversation);
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM messages WHERE project=? AND channel=? AND source_key=?",
          )
          .get(c.project, c.channel, a.sourceKey)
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
          sourceKey: a.sourceKey,
          targetAgentId: c.agent,
          actorId: a.actorId,
          body: a.body,
        },
      );
      if (
        record.duplicate ||
        this.#db
          .prepare("SELECT seq FROM messages WHERE id=?")
          .get(record.messageId).seq <= e.enabled_after
      )
        fail("existing_journal_task");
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
          a.sourceKey,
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
          actorId: a.actorId,
          sourceKey: a.sourceKey,
          authorizationVersion: a.authorizationVersion,
          sendTarget,
          approvalId: e.approval,
        });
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
