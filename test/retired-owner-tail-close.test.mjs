// The retired owner-pilot tail close: a 6-route Codex chain whose first five
// rows are blocked/closed and whose independent login-renewal tail stayed
// enabled/enabled behind a revoked enrollment. The only supported close is the
// trusted in-place reconciliation joined to the ledger's physical evidence and
// the owner's authorization message; every refusal leaves state untouched.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFile } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import {
  ownerApprovals,
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
  ownerRenewalApprovalId,
  independentApproval,
  independentLoginRenewal,
  ownerOperations,
  ownerChannel,
  matchesOwnerHistory,
  reconcileRetiredOwnerTail,
  retiredOwnerTailRoute,
  ownerSettlementAuthorization,
  ownerSettlementAuthorizationText,
  successorOperationId,
  renewalScopeDigest,
} from "../src/managed-owner-pilot-contract.mjs";
import {
  installSuccessorLinkSchema,
  inspectPredecessor,
  inspectRetiredTail,
} from "../src/owner-pilot-successor-ledger.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { validateControl } from "../src/context-protocol.mjs";
import { Store, verifyWorkerOutboxState } from "../src/core.mjs";

const writeFileAsync = promisify(writeFile);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const PROJECT = "p";
const OWNER = "owner";
const APP = "app";
const CHAT = "oc_dm";
const WORKSPACE = "/tmp/ws";
const LEDGER_FILE_ID = "a".repeat(64);
const BASE_PREDECESSOR = "b".repeat(64);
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
// Depth 1-4 operation ids carry the legacy successor shape core requires.
const legacyOperationId = (i) => "successor." + EXPIRES + "." + sha("legacy-" + i);

// ----- Core state: six routes and five operations shaped like production -----

function renewalOperation(predecessor = BASE_PREDECESSOR) {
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

function coreState({
  tailOpen = true,
  chainEvidence = undefined,
  settlement = undefined,
} = {}) {
  const evidence = (i) => chainEvidence?.[i] ?? BASE_PREDECESSOR;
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
      ledgerFileId: LEDGER_FILE_ID,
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
  if (settlement !== undefined) state.ownerPilotSettlement = settlement;
  return state;
}

// The history inspectRetiredTail returns for the fixture ledger, fabricated
// for the pure contract tests (the joined test derives it from SQLite).
const chainHistory = () =>
  APPROVALS.map((approvalId, i) => ({
    approvalId,
    enrollmentId: `e${i}`,
    dispatchId: `d${i}`,
    sourceKey: `sk${i}`,
    launchId: `l${i}`,
    stopReceipt: `receipt:stopped-${i}`,
    loginLaunchId: i === 0 ? null : `l${i}`,
    processExits: [
      { role: "app-server", receipt: `receipt:exit-a-${i}` },
      { role: "probe", receipt: `receipt:exit-b-${i}` },
    ],
    ...(i > 0 && {
      operationId: i === 5 ? renewalOperation().operationId : legacyOperationId(i),
      evidence: BASE_PREDECESSOR,
    }),
  }));

const settlementInput = () => ({
  authorizationMessageId: randomUUID(),
  ledgerFileId: LEDGER_FILE_ID,
});
// The Core-owned authorization message the settlement must name.
const authorizedState = (input = settlementInput()) => {
  const state = coreState();
  state.messages.push(authorizationMessage({ id: input.authorizationMessageId }));
  return { state, input };
};

// ----- 1. contract: reconcileRetiredOwnerTail -----

test("reconcileRetiredOwnerTail closes only the enabled tail of a complete chain", () => {
  const { state, input } = authorizedState();
  const settlement = reconcileRetiredOwnerTail(state, chainHistory(), input);
  const routes = state.managedRuntimeRoutes.activations;
  assert.equal(routes.length, 6);
  assert.deepEqual(
    routes.map((r) => [r.state, r.code]),
    Array.from({ length: 6 }, () => ["blocked", "closed"]),
  );
  assert.equal(settlement.approvalId, independentLoginRenewal);
  assert.equal(settlement.activationId, state.ownerIndependentLoginRenewal.operationId);
  assert.equal(settlement.ledgerFileId, LEDGER_FILE_ID);
  assert.equal(/^[a-f0-9]{64}$/.test(settlement.evidenceDigest), true);
  assert.equal(state.ownerPilotSettlement, settlement);
  assert.equal(
    retiredOwnerTailRoute(state, settlement.activationId),
    undefined,
  );
});

test("reconcileRetiredOwnerTail is idempotent and never rewrites a settled chain", () => {
  const { state, input } = authorizedState();
  const first = reconcileRetiredOwnerTail(state, chainHistory(), input);
  const routesBefore = structuredClone(state.managedRuntimeRoutes.activations);
  const second = reconcileRetiredOwnerTail(state, chainHistory(), input);
  assert.equal(second, first);
  assert.deepEqual(state.managedRuntimeRoutes.activations, routesBefore);
});

test("reconcileRetiredOwnerTail refuses a settlement bound to another tail", () => {
  const { state, input } = authorizedState();
  reconcileRetiredOwnerTail(state, chainHistory(), input);
  // A tail route replaced in place no longer matches the settlement record.
  state.managedRuntimeRoutes.activations[5] = {
    ...state.managedRuntimeRoutes.activations[5],
    activationId: "successor.1795792249999." + "d".repeat(64),
  };
  assert.throws(
    () => reconcileRetiredOwnerTail(state, chainHistory(), settlementInput()),
    /settlement mismatch/,
  );
});

test("reconcileRetiredOwnerTail refuses an incomplete chain or a missing tail", () => {
  // No renewal operation: the chain is shorter than the production anchor.
  const short = coreState();
  delete short.ownerIndependentLoginRenewal;
  delete short.ownerIndependentTrial;
  short.managedRuntimeRoutes.activations = short.managedRuntimeRoutes.activations.slice(0, 4);
  assert.throws(
    () => reconcileRetiredOwnerTail(short, chainHistory().slice(0, 4), settlementInput()),
    /Retired owner tail unavailable/,
  );
  // The tail is already closed without a settlement: nothing reconciles twice.
  const closed = coreState({ tailOpen: false });
  assert.throws(
    () => reconcileRetiredOwnerTail(closed, chainHistory(), settlementInput()),
    /Retired owner tail unavailable/,
  );
  assert.equal(
    retiredOwnerTailRoute(closed, closed.ownerIndependentLoginRenewal.operationId),
    undefined,
  );
  // An extra non-owner route breaks the routes = operations + 1 shape.
  const extra = coreState();
  extra.managedRuntimeRoutes.activations.push({
    ...routeRow(extra.ownerIndependentLoginRenewal, 5),
    activationId: randomUUID(),
    approvalId: "ordinary-approval",
    scope: { projectId: PROJECT, channelId: "private:oc_other", agentId: OWNER },
    enrollmentId: null,
    state: "activating",
    code: "activation_pending",
    sources: [],
  });
  assert.throws(
    () => reconcileRetiredOwnerTail(extra, chainHistory(), settlementInput()),
    /Retired owner tail unavailable/,
  );
});

test("reconcileRetiredOwnerTail refuses history that disagrees with the chain", () => {
  const { state, input } = authorizedState();
  // A tampered dispatch id on the tail row.
  const tampered = chainHistory();
  tampered[5] = { ...tampered[5], dispatchId: "dX" };
  assert.throws(
    () => reconcileRetiredOwnerTail(state, tampered, input),
    /receipts disagree/,
  );
  assert.equal(state.ownerPilotSettlement, undefined);
  assert.equal(state.managedRuntimeRoutes.activations[5].state, "enabled");
  // A history that is not the full chain.
  assert.throws(
    () => reconcileRetiredOwnerTail(state, chainHistory().slice(0, 5), input),
    /Retired owner tail unavailable/,
  );
  // Wrong approval on the tail row: the owner history has no such depth.
  const renamed = chainHistory();
  renamed[5] = { ...renamed[5], approvalId: ownerApprovals[5] };
  assert.throws(
    () => reconcileRetiredOwnerTail(state, renamed, input),
    /receipts disagree/,
  );
  assert.equal(state.ownerPilotSettlement, undefined);
});

test("matchesOwnerHistory still refuses a six-row history on a short chain", () => {
  const short = coreState();
  delete short.ownerIndependentLoginRenewal;
  delete short.ownerIndependentTrial;
  short.managedRuntimeRoutes.activations = short.managedRuntimeRoutes.activations.slice(0, 4);
  assert.equal(
    matchesOwnerHistory(
      short.managedRuntimeRoutes.activations,
      ownerOperations(short),
      chainHistory(),
    ),
    false,
  );
});

// ----- 2. contract: ownerSettlementAuthorization (Core-only authorization) -----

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

test("ownerSettlementAuthorization verifies the pinned message id whole, not the words", () => {
  const state = coreState();
  const message = authorizationMessage();
  state.messages.push(message);
  assert.equal(ownerSettlementAuthorization(state, PROJECT, message.id), message);
  // The same words elsewhere — another project, a redelivery — neither
  // invalidate the pinned fact nor can be claimed by text alone: a wrong or
  // unknown id finds no authorization even with identical text in the store.
  state.messages.push(authorizationMessage({ id: randomUUID() }));
  assert.equal(ownerSettlementAuthorization(state, PROJECT, message.id), message);
  assert.equal(ownerSettlementAuthorization(state, PROJECT, randomUUID()), undefined);
});

test("ownerSettlementAuthorization refuses wrong id, project, actor, chat or text", () => {
  const state = coreState();
  const message = authorizationMessage();
  state.messages.push(message);
  assert.equal(ownerSettlementAuthorization(state, PROJECT, message.id), message);
  const refused = (overrides, id = message.id, project = PROJECT) => {
    const probe = coreState();
    probe.messages.push(authorizationMessage(overrides));
    return ownerSettlementAuthorization(probe, project, id);
  };
  assert.equal(refused({ id: randomUUID() }), undefined);
  assert.equal(ownerSettlementAuthorization(state, "other", message.id), undefined);
  assert.equal(refused({ source: { ...message.source, actorId: "stranger" } }), undefined);
  assert.equal(refused({ source: { ...message.source, senderType: "bot" } }), undefined);
  assert.equal(refused({ source: { ...message.source, chatId: "oc_else" } }), undefined);
  assert.equal(refused({ source: { ...message.source, chatType: "group" } }), undefined);
  assert.equal(refused({ source: { ...message.source, source: "slack" } }), undefined);
  assert.equal(refused({ direction: "outbound" }), undefined);
  assert.equal(refused({ text: "同意结清别的试点" }), undefined);
  assert.equal(refused({ status: "queued" }), undefined);
  // Missing authorization entirely.
  assert.equal(
    ownerSettlementAuthorization(coreState(), PROJECT, message.id),
    undefined,
  );
});

// ----- 3. SQLite: the physical chain and inspectRetiredTail -----

function chainLedger(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-retired-tail-")));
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
    // The depth-3 settled uncertain turn must exist before its dispatch
    // references the session; one released session, one turn, an accepted
    // receipt and the physical-stop receipt with matching hashes.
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
    db.prepare("INSERT INTO managed_dispatch_targets(dispatch,target_json) VALUES(?,?)").run(
      `d${i}`,
      JSON.stringify(input.target),
    );
  }
  // Five immutable successor-operation links, each carrying the chained
  // predecessor digest the inspector itself derives; the tail link's operation
  // is the scoped renewal operation id bound to that same digest.
  installSuccessorLinkSchema(db);
  for (let i = 1; i < 6; i++) {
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

test("inspectRetiredTail joins the whole six-row chain to its physical evidence", (t) => {
  const { db } = chainLedger(t);
  const tail = inspectRetiredTail(db, PROJECT);
  assert.equal(tail.nextApproval, independentLoginRenewal);
  assert.equal(tail.dispatchId, "d5");
  assert.equal(tail.code, "auth_grant_deadline");
  assert.equal(tail.enrollmentId, "e5");
  assert.equal(tail.history.length, 6);
  assert.deepEqual(
    tail.history.map((row) => row.approvalId),
    APPROVALS,
  );
  assert.deepEqual(
    tail.history.map((row) => row.operationId),
    [undefined, legacyOperationId(1), legacyOperationId(2), legacyOperationId(3),
    legacyOperationId(4),
      renewalOperation(tail.history[5].evidence).operationId],
  );
  // The joined history closes the Core state whose shape production holds.
  const input = settlementInput();
  const state = coreState({ chainEvidence: tail.history.map((row) => row.evidence) });
  state.messages.push(authorizationMessage({ id: input.authorizationMessageId }));
  assert.equal(matchesOwnerHistory(
    state.managedRuntimeRoutes.activations.map((r, i) =>
      i === 5 ? { ...r, state: "blocked", code: "closed" } : r,
    ),
    ownerOperations(state),
    tail.history,
  ), true);
  const settlement = reconcileRetiredOwnerTail(state, tail.history, input);
  assert.equal(state.managedRuntimeRoutes.activations[5].state, "blocked");
  assert.equal(state.managedRuntimeRoutes.activations[5].code, "closed");
  assert.equal(settlement.activationId, tail.history[5].operationId);
});

test("inspectRetiredTail refuses a chain whose tail process is still alive", (t) => {
  const { db } = chainLedger(t);
  db.prepare(
    "UPDATE managed_processes SET exit_receipt=NULL WHERE launch='l5' AND role='probe'",
  ).run();
  assert.throws(() => inspectRetiredTail(db, PROJECT), Error);
});

test("inspectRetiredTail refuses a tail whose deadline shape is not zero-submission", (t) => {
  const { db } = chainLedger(t);
  // A login-start diagnostic on the tail is not the retired deadline shape.
  db.prepare("UPDATE managed_dispatches SET code='auth_login_start_rpc_failed' WHERE id='d5'").run();
  assert.throws(() => inspectRetiredTail(db, PROJECT), Error);
  // A dispatch that reached its launch is not a zero-submission deadline.
  db.prepare("UPDATE managed_dispatches SET code='auth_grant_deadline', launch='l5' WHERE id='d5'").run();
  assert.throws(() => inspectRetiredTail(db, PROJECT), Error);
});

// ----- 4. conversation-store + protocol wiring -----

test("inspectRetiredOwnerPilot reads the ledger only under its own file identity", (t) => {
  const { ledgerFile, db } = chainLedger(t);
  db.close();
  const store = new ConversationStore(ledgerFile);
  t.after(() => store.close());
  const ledgerFileId = store.ledgerFileId;
  assert.equal(typeof ledgerFileId, "string");
  const tail = store.inspectRetiredOwnerPilot({ ledgerFileId, projectId: PROJECT });
  assert.equal(tail.nextApproval, independentLoginRenewal);
  assert.equal(tail.history.length, 6);
  assert.throws(
    () =>
      store.inspectRetiredOwnerPilot({
        ledgerFileId: "f".repeat(64),
        projectId: PROJECT,
      }),
    /Original ledger unavailable/,
  );
  // The control protocol accepts exactly these fields for the read action.
  validateControl("inspectRetiredOwnerPilot", { ledgerFileId, projectId: PROJECT });
  assert.throws(() =>
    validateControl("inspectRetiredOwnerPilot", {
      ledgerFileId,
      projectId: PROJECT,
      extra: 1,
    }),
  );
});

// ----- 5. core: settlement record validation -----

const settlementRecord = () => ({
  activationId: renewalOperation().operationId,
  approvalId: independentLoginRenewal,
  authorizationMessageId: randomUUID(),
  ledgerFileId: LEDGER_FILE_ID,
  settledAt: 1795792000000,
  evidenceDigest: sha("evidence"),
});

async function storedState(t, state) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-retired-core-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFileAsync(file, JSON.stringify(state));
  const store = new Store(file);
  await store.load();
  return store;
}

test("core accepts a settlement bound to the closed tail of the full chain", async (t) => {
  const state = coreState({ tailOpen: false });
  state.ownerPilotSettlement = settlementRecord();
  const store = await storedState(t, state);
  assert.equal(store.snapshot().ownerPilotSettlement.approvalId, independentLoginRenewal);
  // The settlement survives a verification pass on the sealed state.
  assert.equal(verifyWorkerOutboxState(JSON.stringify(store.snapshot())), "cingcing-worker-outbox-v1");
});

test("core refuses a settlement over an open tail or a broken chain", async (t) => {
  // The tail is still enabled: no settlement may exist.
  const open = coreState();
  open.ownerPilotSettlement = settlementRecord();
  assert.throws(() => verifyWorkerOutboxState(JSON.stringify(open)), TypeError);
  // No renewal operation: nothing to bind the settlement to.
  const short = coreState({ tailOpen: false });
  short.ownerPilotSettlement = settlementRecord();
  delete short.ownerIndependentLoginRenewal;
  assert.throws(() => verifyWorkerOutboxState(JSON.stringify(short)), TypeError);
  // The settlement must name the renewal operation, not another activation.
  const other = coreState({ tailOpen: false });
  other.ownerPilotSettlement = { ...settlementRecord(), activationId: legacyOperationId(1) };
  assert.throws(() => verifyWorkerOutboxState(JSON.stringify(other)), TypeError);
  // The ledger identity must be the anchor's.
  const alien = coreState({ tailOpen: false });
  alien.ownerPilotSettlement = {
    ...settlementRecord(),
    ledgerFileId: "f".repeat(64),
  };
  assert.throws(() => verifyWorkerOutboxState(JSON.stringify(alien)), TypeError);
});

test("core never lets a written settlement be rewritten or removed", async (t) => {
  const state = coreState({ tailOpen: false });
  state.ownerPilotSettlement = settlementRecord();
  const store = await storedState(t, state);
  await assert.rejects(
    () =>
      store.transact((draft) => {
        draft.ownerPilotSettlement = {
          ...draft.ownerPilotSettlement,
          settledAt: 1,
        };
      }),
    TypeError,
  );
  await assert.rejects(
    () =>
      store.transact((draft) => {
        delete draft.ownerPilotSettlement;
      }),
    TypeError,
  );
});
