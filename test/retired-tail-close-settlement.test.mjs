// The seam between the product's trusted retired-owner-tail close (7aedfad,
// merged temporarily) and the release chain settlement (5a88374): on the same
// real six-row v6 ledger fixture, the release prepare validation stays red
// while the tail is enabled, the trusted close then settles it in place, and
// afterwards the same ledger — under its own physical identity, with the
// depth-3 original unknown retained — decides the pilot settled, read-only.
// Fixture rows mirror test/retired-owner-tail-close.test.mjs (the joined
// chainLedger and coreState builders), kept local so this file is
// cherry-pickable beside the merge without running that suite twice.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ownerApprovals,
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
  ownerRenewalApprovalId,
  independentApproval,
  independentLoginRenewal,
  ownerChannel,
  ownerSettlementAuthorizationText,
  successorOperationId,
  renewalScopeDigest,
  reconcileRetiredOwnerTail,
} from "../src/managed-owner-pilot-contract.mjs";
import { pilotShape } from "../src/managed-pilot-profile.mjs";
import { installSuccessorLinkSchema, inspectPredecessor } from "../src/owner-pilot-successor-ledger.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { pilotSettlement, pilotLedgerFileId } from "../scripts/release/pilot-settlement.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const PROJECT = "p";
const OWNER = "owner";
const APP = "app";
const CHAT = "oc_dm";
const WORKSPACE = "/tmp/ws";
const EXPIRES = 1795792240634;
const AUTHORIZATION_TEXT = ownerSettlementAuthorizationText;
const APPROVALS = [
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
  ownerRenewalApprovalId,
  ownerApprovals[3],
  independentApproval,
  independentLoginRenewal,
];
const legacyOperationId = (i) => "successor." + EXPIRES + "." + sha("legacy-" + i);

function renewalOperation(predecessor) {
  const nonce = "1c934cea-3b7d-4e1a-9f60-2ad4c8f20b19";
  const digest = renewalScopeDigest(nonce, PROJECT, predecessor, {
    userIdSha256: sha("user"),
    workspaceId: "ws",
    backendOrigin: "https://example",
    planType: "pro",
  });
  return {
    operationId: successorOperationId(predecessor, "sk5", "body 5", EXPIRES,
      independentLoginRenewal, { nonce, digest }),
    confirmedAccountScope: digest,
    sourceKey: "sk5",
    eventId: "ce5",
    inputDigest: sha("body 5"),
    predecessor,
    predecessorDispatchId: "d4",
    predecessorEnrollmentId: "e4",
    originalApproval: ownerPilotApprovalId,
    approvalId: independentLoginRenewal,
    projectId: PROJECT,
    chatId: CHAT,
    ownerId: OWNER,
    appId: APP,
    bindingRevision: 1,
  };
}

const routeRow = (renewal, i, { tailOpen = true } = {}) => ({
  activationId: i === 5 ? renewal.operationId : legacyOperationId(i),
  approvalId: APPROVALS[i],
  approvalRevision: 1,
  scope: { projectId: PROJECT, channelId: ownerChannel(APPROVALS[i]), agentId: OWNER },
  sourceAudience: { externalChatId: CHAT, chatType: "p2p" },
  actorId: OWNER,
  endpoint: { endpointId: APP, appId: APP, brand: "feishu", ownerId: OWNER },
  targetId: OWNER,
  bindingRevision: 1,
  workspaceRealpath: WORKSPACE,
  profileId: "profile",
  profileRevision: 1,
  contractVersion: "owner-readonly-v1",
  costApprovalId: i < 4 ? ownerPilotApprovalId : independentApproval,
  state: i === 5 && tailOpen ? "enabled" : "blocked",
  code: i === 5 && tailOpen ? "enabled" : "closed",
  enrollmentId: `e${i}`,
  sources: [
    {
      sourceKey: `sk${i}`,
      eventId: `ce${i}`,
      inputDigest: sha(`body ${i}`),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: `d${i}`,
    },
  ],
});

function coreState({ tailOpen = true, chainEvidence = undefined, ledgerFileId } = {}) {
  const evidence = (i) => chainEvidence?.[i];
  const renewal = renewalOperation(evidence(5));
  const owner = {
    operationId: legacyOperationId(1),
    sourceKey: "sk1",
    eventId: "ce1",
    inputDigest: sha("body 1"),
    predecessor: evidence(1),
    predecessorDispatchId: "d0",
    predecessorEnrollmentId: "e0",
    originalApproval: ownerPilotApprovalId,
    approvalId: ownerSuccessorApprovalId,
    projectId: PROJECT,
    chatId: CHAT,
    ownerId: OWNER,
    appId: APP,
    bindingRevision: 1,
  };
  const second = {
    ...owner,
    operationId: legacyOperationId(2),
    approvalId: ownerRenewalApprovalId,
    sourceKey: "sk2",
    eventId: "ce2",
    inputDigest: sha("body 2"),
    predecessor: evidence(2),
    predecessorDispatchId: "d1",
    predecessorEnrollmentId: "e1",
  };
  const third = {
    ...owner,
    operationId: legacyOperationId(3),
    approvalId: ownerApprovals[3],
    sourceKey: "sk3",
    eventId: "ce3",
    inputDigest: sha("body 3"),
    predecessor: evidence(3),
    predecessorDispatchId: "d2",
    predecessorEnrollmentId: "e2",
  };
  const fourth = {
    ...owner,
    operationId: legacyOperationId(4),
    approvalId: independentApproval,
    sourceKey: "sk4",
    eventId: "ce4",
    inputDigest: sha("body 4"),
    predecessor: evidence(4),
    predecessorDispatchId: "d3",
    predecessorEnrollmentId: "e3",
    decisionMessageId: randomUUID(),
    decisionEventId: randomUUID(),
  };
  const state = {
    ownerPilotLedger: {
      approvalId: ownerPilotApprovalId,
      projectId: PROJECT,
      chatId: CHAT,
      appId: APP,
      ownerId: OWNER,
      bindingRevision: 1,
      ledgerFileId,
    },
    ownerPilotSuccessor: owner,
    ownerPilotRenewal: second,
    ownerPilotRenewals: [third],
    ownerIndependentTrial: fourth,
    ownerIndependentLoginRenewal: renewal,
    projects: [
      {
        id: PROJECT,
        name: "anchor",
        workspacePath: WORKSPACE,
        worktreeId: "wt",
        terminalHandle: "th",
        harness: "codex",
        status: "active",
        appId: APP,
        ownerId: OWNER,
        ownerChatId: CHAT,
        allowedChatIds: [CHAT],
      },
    ],
    messages: [],
    managedRuntimeRoutes: {
      version: 1,
      activations: APPROVALS.map((_, i) => routeRow(renewal, i, { tailOpen })),
    },
  };
  return state;
}

const authorizationMessage = (overrides = {}) => ({
  id: randomUUID(),
  projectId: PROJECT,
  direction: "inbound",
  kind: "message",
  text: AUTHORIZATION_TEXT,
  status: "received",
  createdAt: 1795792000000,
  source: {
    messageId: "om_auth",
    eventId: "ev_auth",
    source: "feishu",
    messageType: "text",
    chatType: "p2p",
    chatId: CHAT,
    actorId: OWNER,
    senderType: "user",
  },
  ...overrides,
});

// The real six-row v6 ledger: five settled rows ending in their verified
// codes, the depth-3 row the original unknown (provider_unavailable behind a
// released session, an uncertain turn and its accepted receipt), and the
// enabled login-renewal tail whose only ending is the zero-submission
// auth_grant_deadline. Links carry the predecessor digests the inspector
// itself derives.
function chainLedger(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-tail-seam-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => {
    try { db.close(); } catch {}
  });
  db.exec("INSERT INTO agents VALUES('p','owner')");
  for (let i = 0; i < 6; i++) {
    db.prepare("INSERT INTO channels(project,id,kind,main_agent) VALUES('p',?,'private','owner')")
      .run(ownerChannel(APPROVALS[i]));
    db.prepare("INSERT INTO conversations(id,project,channel,agent) VALUES(?, 'p', ?, 'owner')")
      .run(`c${i}`, ownerChannel(APPROVALS[i]));
    db.prepare(
      "INSERT INTO managed_enrollments(id,conversation,approval,owner,authorization_version,workspace,profile,enabled_after) VALUES(?,?,?,?,1,?,'profile',0)",
    ).run(`e${i}`, `c${i}`, APPROVALS[i], OWNER, WORKSPACE);
    db.prepare(
      "INSERT INTO managed_enrollment_lifecycle(enrollment,state,reason) VALUES(?,'revoked','revoked')",
    ).run(`e${i}`);
    db.prepare(
      "INSERT INTO managed_launches(id,enrollment,owner,workspace,state,code,stop_receipt) VALUES(?,?,?,?,'stopped',NULL,?)",
    ).run(`l${i}`, `e${i}`, OWNER, WORKSPACE, `receipt:stopped-${i}`);
    db.prepare(
      "INSERT INTO managed_processes(launch,process_key,role,pid,exit_receipt) VALUES(?,'app-server','app-server',?,?)",
    ).run(`l${i}`, 1000 + i, `receipt:exit-a-${i}`);
    db.prepare(
      "INSERT INTO managed_processes(launch,process_key,role,pid,exit_receipt) VALUES(?,'probe','probe',?,?)",
    ).run(`l${i}`, 2000 + i, `receipt:exit-b-${i}`);
    if (i > 0)
      db.prepare("INSERT INTO managed_restricted_logins(enrollment,launch) VALUES(?,?)")
        .run(`e${i}`, `l${i}`);
    db.prepare(
      "INSERT INTO messages(id,project,channel,source_key,conversation,agent,actor,body) VALUES(?,?,?,?,?,?,?,?)",
    ).run(`m${i}`, PROJECT, ownerChannel(APPROVALS[i]), `sk${i}`, `c${i}`, OWNER, OWNER, `body ${i}`);
    db.prepare("INSERT INTO tasks(id,message,status) VALUES(?,?,?)").run(
      `t${i}`,
      `m${i}`,
      i === 3 ? "uncertain" : "queued",
    );
    if (i === 3) {
      db.prepare(
        `INSERT INTO owned_sessions(id,conversation,provider,provider_session,capability_version,
          generation,contract_version,runtime_owner,ownership_epoch,creation_receipt,origin,
          access_mode,channel_kind,state,contract_receipt,stop_receipt)
         VALUES('s3','c3','codex','ps3','codex-0.170.0-context-v1',7,'owner-readonly-v1',?,8,
          'cr3','new-owned','read-only','private','released',NULL,?)`,
      ).run(OWNER, "receipt:stopped-3");
      db.prepare(
        `INSERT INTO managed_turns(id,conversation,session,generation,ownership_epoch,task,message,
          input_json,input_seq,status,writer_held,submission_id,provider_turn,accept_receipt,
          terminal_receipt,uncertain_reason)
         VALUES('mt3','c3','s3',7,7,'t3','m3',?,0,'uncertain',0,'sub3','pt3','ar3',NULL,
          'physical_stop_unreconciled')`,
      ).run(JSON.stringify({ sourceKey: "sk3" }));
      db.prepare(
        "INSERT INTO managed_receipts(session,receipt,turn_id,kind,payload_hash) VALUES(?,?,?,?,?)",
      ).run("s3", "ar3", "mt3", "accepted",
        sha(JSON.stringify({ submissionId: "sub3", providerTurnId: "pt3" })));
      db.prepare(
        "INSERT INTO managed_receipts(session,receipt,turn_id,kind,payload_hash) VALUES(?,?,?,?,?)",
      ).run("s3", "receipt:stopped-3", "s3", "physical-stop",
        sha(JSON.stringify({ providerSessionId: "ps3", ownershipEpoch: 7 })));
    }
    const target = {
      version: 1,
      projectId: PROJECT,
      channelId: ownerChannel(APPROVALS[i]),
      agentId: OWNER,
      conversationId: `c${i}`,
      ownerId: OWNER,
      endpointId: APP,
      actorId: OWNER,
      sourceKey: `sk${i}`,
      authorizationVersion: 1,
      approvalId: APPROVALS[i],
      approvalRevision: 1,
      appId: APP,
      brand: "feishu",
      externalChatId: CHAT,
      chatType: "p2p",
      targetId: OWNER,
      bindingRevision: 1,
    };
    const input = {
      sourceKey: `sk${i}`,
      authorizationVersion: 1,
      references: [],
      actorId: OWNER,
      body: `body ${i}`,
      target: { ownerId: OWNER, endpointId: APP },
      sendTarget: {
        approvalId: APPROVALS[i],
        approvalRevision: 1,
        appId: APP,
        brand: "feishu",
        externalChatId: CHAT,
        chatType: "p2p",
        targetId: OWNER,
        bindingRevision: 1,
      },
    };
    db.prepare(
      "INSERT INTO managed_dispatches(id,enrollment,task,message,source_key,input_json,launch,session,generation,epoch,code) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      `d${i}`,
      `e${i}`,
      `t${i}`,
      `m${i}`,
      `sk${i}`,
      JSON.stringify(input),
      ...(i === 3 ? [`l${i}`, "s3", 7, 7] : [null, null, null, null]),
      i === 0
        ? "store_unavailable"
        : i === 1
          ? "store_unavailable"
          : i === 2
            ? "auth_postverification_open_failed"
            : i === 3
              ? "provider_unavailable"
              : i === 4
                ? "auth_login_start_rpc_failed"
                : "auth_grant_deadline",
    );
    db.prepare(
      "INSERT INTO managed_send_targets(dispatch,target_json,target_digest) VALUES(?,?,?)",
    ).run(`d${i}`, JSON.stringify(target), sha(JSON.stringify(target)));
    db.prepare(
      "INSERT INTO managed_dispatch_targets(dispatch,target_json) VALUES(?,?)",
    ).run(`d${i}`, JSON.stringify(input.target));
  }
  installSuccessorLinkSchema(db);
  for (let i = 1; i < 6; i++) {
    // Each link carries the predecessor digest the inspector itself derives
    // for the row it admits; the tail link's operation is the scoped renewal
    // operation id bound to that same digest.
    const previous = inspectPredecessor(db, PROJECT, APPROVALS[i]);
    db.prepare(
      "INSERT INTO managed_owner_successor_operations(operation,predecessor,successor,evidence,original_approval,owner_source) VALUES(?,?,?,?,?,?)",
    ).run(
      i === 5 ? renewalOperation(previous.predecessor).operationId : legacyOperationId(i),
      `d${i - 1}`,
      `d${i}`,
      previous.predecessor,
      ownerPilotApprovalId,
      `sk${i}`,
    );
  }
  return { dir, ledgerFile, db };
}

// ----- the seam -----

test("close→prepare: the enabled tail is red at prepare, the trusted close settles the same chain, same ledger, unknown retained", (t) => {
  const { ledgerFile, db } = chainLedger(t);
  // The trusted read: the store hands out the whole chain only under its own
  // physical file identity — what closeRetiredOwnerPilot inspects with.
  const store = new ConversationStore(ledgerFile);
  t.after(() => {
    try { store.close(); } catch {}
  });
  const ledgerFileId = store.ledgerFileId;
  const tail = store.inspectRetiredOwnerPilot({ ledgerFileId, projectId: PROJECT });
  assert.equal(tail.code, "auth_grant_deadline");
  assert.equal(tail.history.length, 6);
  const authorizationMessageId = randomUUID();
  const state = coreState({ chainEvidence: tail.history.map((row) => row.evidence), ledgerFileId });
  state.messages.push(authorizationMessage({ id: authorizationMessageId }));
  // The trusted ingress input is exactly the three protocol fields; the
  // ledger identity is never caller-supplied — Core derives it from the
  // context authority (here, the store's own physical identity).
  const input = { projectId: PROJECT, activationId: state.ownerIndependentLoginRenewal.operationId, authorizationMessageId };
  assert.equal(pilotShape(input, ["projectId", "activationId", "authorizationMessageId"]), true);
  const settle = (anchor = state.ownerPilotLedger, activations = state.managedRuntimeRoutes.activations) =>
    pilotSettlement({
      ledgerFile,
      state: { ...state, ownerPilotLedger: anchor, managedRuntimeRoutes: { version: 1, activations } },
      projectId: PROJECT,
    });

  // Red first, on the real fixture: the enabled tail keeps prepare refused,
  // and a substituted ledger identity is a lost ledger, not a settled pilot.
  assert.deepEqual(settle(), {
    settled: false,
    code: "PILOT_ROUTE_OPEN",
    message: "STOP BLOCKED: R5 pilot has not durably ended",
  });
  assert.equal(
    settle({ ...state.ownerPilotLedger, ledgerFileId: "b".repeat(64) }).code,
    "PILOT_LEDGER_IDENTITY",
  );
  const ledgerDigestBefore = sha(readFileSync(ledgerFile));

  // The wiring contract gap, pinned: the three-field trusted input alone can
  // never close — the reconciliation demands the ledger identity, and
  // pilotShape's exact key set keeps the caller from supplying it. The
  // identity must be bound by the trusted wiring itself (narrowest fix).
  assert.throws(
    () => reconcileRetiredOwnerTail(state, tail.history, input),
    /Retired owner tail unavailable/,
  );
  assert.equal(state.ownerPilotSettlement, undefined);
  assert.equal(state.managedRuntimeRoutes.activations[5].state, "enabled");

  // The trusted close, bound to the candidate start and the identity Core
  // itself derived: exactly what closeRetiredOwnerPilot must hand the
  // reconciliation — the three-field input plus the authority's file identity.
  const settlement = reconcileRetiredOwnerTail(state, tail.history, { ...input, ledgerFileId });
  assert.equal(state.managedRuntimeRoutes.activations[5].state, "blocked");
  assert.equal(state.managedRuntimeRoutes.activations[5].code, "closed");
  assert.equal(settlement.ledgerFileId, ledgerFileId);
  assert.equal(settlement.activationId, tail.history[5].operationId);

  // Green: the release prepare validation now settles the closed chain.
  const result = settle();
  assert.equal(result.settled, true);
  assert.deepEqual(result.facts, {
    schema: 6,
    ledgerFileId,
    enrollmentId: "e0",
    lifecycle: "revoked",
    anchorDigest: handoverDigest(state.ownerPilotLedger),
    activationsDigest: handoverDigest(state.managedRuntimeRoutes.activations),
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.facts));

  // Same ledger, byte for byte, and the original unknown retained: the close
  // and the settlement never wrote to it.
  assert.equal(sha(readFileSync(ledgerFile)), ledgerDigestBefore);
  const unknown = {
    turn: db.prepare("SELECT * FROM managed_turns WHERE id='mt3'").get(),
    receipts: db.prepare("SELECT receipt, kind FROM managed_receipts WHERE session='s3' ORDER BY receipt").all()
      .map((r) => ({ receipt: r.receipt, kind: r.kind })),
    dispatch: db.prepare("SELECT id, code, launch, session FROM managed_dispatches WHERE id='d3'").get(),
    task: db.prepare("SELECT id, status FROM tasks WHERE id='t3'").get(),
    session: db.prepare("SELECT id, state FROM owned_sessions WHERE id='s3'").get(),
  };
  assert.equal(unknown.turn.status, "uncertain");
  assert.equal(unknown.turn.uncertain_reason, "physical_stop_unreconciled");
  assert.deepEqual(unknown.receipts, [
    { receipt: "ar3", kind: "accepted" },
    { receipt: "receipt:stopped-3", kind: "physical-stop" },
  ]);
  assert.equal(unknown.dispatch.code, "provider_unavailable");
  assert.equal(unknown.task.status, "uncertain");
  assert.equal(unknown.session.state, "released");
});
