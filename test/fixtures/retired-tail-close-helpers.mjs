// Shared by test/retired-owner-tail-close-review.test.mjs and its real-handler
// peer (test/fixtures/retired-tail-close-peer.mjs): the production-shaped
// retired owner-pilot tail as Core state, as the physical six-row SQLite chain,
// and the owner's authorization as the Feishu intake records it.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ownerApprovals,
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
  ownerRenewalApprovalId,
  independentApproval,
  independentLoginRenewal,
  ownerOperations,
  ownerChannel,
  reconcileRetiredOwnerTail,
  retiredOwnerTailRoute,
  ownerSettlementAuthorization,
  ownerSettlementAuthorizationText,
  successorOperationId,
  renewalScopeDigest,
} from "../../src/managed-owner-pilot-contract.mjs";
import {
  installSuccessorLinkSchema,
  inspectPredecessor,
  inspectRetiredTail,
} from "../../src/owner-pilot-successor-ledger.mjs";
import { ConversationStore, fileIdentity } from "../../src/conversation-store.mjs";
import { Store } from "../../src/core.mjs";

const writeFileAsync = writeFile;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const EXPIRES = 1795792240634;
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
const BASE_PREDECESSOR = "b".repeat(64);
const outcome = (promise) =>
  promise.then(() => "settled", (error) => error.code ?? error.message);

// Site identities, parameterized so the same chain can be built for the pure
// tests ("owner"/"app") and for the fixture project ("FAKE-OWNER"/"FAKE-APP").
function identities(overrides = {}) {
  return {
    project: "p",
    owner: "owner",
    app: "app",
    chat: "oc_dm",
    bindingRevision: 1,
    workspace: "/tmp/ws",
    ledgerFileId: "a".repeat(64),
    ...overrides,
  };
}

function renewalOperation(id, predecessor = BASE_PREDECESSOR) {
  const nonce = "1c934cea-3b7d-4e1a-9f60-2ad4c8f20b19";
  const digest = renewalScopeDigest(nonce, id.project, predecessor, {
    userIdSha256: sha("user"),
    workspaceId: "ws",
    backendOrigin: "https://example",
    planType: "pro",
  });
  return {
    operationId: successorOperationId(
      predecessor,
      "sk5",
      "body 5",
      EXPIRES,
      independentLoginRenewal,
      { nonce, digest },
    ),
    confirmedAccountScope: digest,
    sourceKey: "sk5",
    eventId: "ce5",
    inputDigest: sha("body 5"),
    predecessor,
    predecessorDispatchId: "d4",
    predecessorEnrollmentId: "e4",
    originalApproval: ownerPilotApprovalId,
    approvalId: independentLoginRenewal,
    projectId: id.project,
    chatId: id.chat,
    ownerId: id.owner,
    appId: id.app,
    bindingRevision: id.bindingRevision,
  };
}

function coreState(id, { tailOpen = true, evidence = [], projectOwner } = {}) {
  const at = (i) => evidence[i] ?? BASE_PREDECESSOR;
  const renewal = renewalOperation(id, at(5));
  const owner = {
    operationId: legacyOperationId(1),
    sourceKey: "sk1",
    eventId: "ce1",
    inputDigest: sha("body 1"),
    predecessor: at(1),
    predecessorDispatchId: "d0",
    predecessorEnrollmentId: "e0",
    originalApproval: ownerPilotApprovalId,
    approvalId: ownerSuccessorApprovalId,
    projectId: id.project,
    chatId: id.chat,
    ownerId: id.owner,
    appId: id.app,
    bindingRevision: id.bindingRevision,
  };
  const second = {
    ...owner,
    operationId: legacyOperationId(2),
    approvalId: ownerRenewalApprovalId,
    sourceKey: "sk2",
    eventId: "ce2",
    inputDigest: sha("body 2"),
    predecessor: at(2),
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
    predecessor: at(3),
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
    predecessor: at(4),
    predecessorDispatchId: "d3",
    predecessorEnrollmentId: "e3",
    decisionMessageId: randomUUID(),
    decisionEventId: randomUUID(),
  };
  const routeRow = (i) => ({
    activationId: i === 5 ? renewal.operationId : legacyOperationId(i),
    approvalId: APPROVALS[i],
    approvalRevision: 1,
    scope: { projectId: id.project, channelId: ownerChannel(APPROVALS[i]), agentId: "owner" },
    sourceAudience: { externalChatId: id.chat, chatType: "p2p" },
    actorId: id.owner,
    endpoint: { endpointId: id.app, appId: id.app, brand: "feishu", ownerId: id.owner },
    targetId: "owner",
    bindingRevision: id.bindingRevision,
    workspaceRealpath: id.workspace,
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
  return {
    ownerPilotLedger: {
      approvalId: ownerPilotApprovalId,
      projectId: id.project,
      chatId: id.chat,
      appId: id.app,
      ownerId: id.owner,
      bindingRevision: id.bindingRevision,
      ledgerFileId: id.ledgerFileId,
    },
    ownerPilotSuccessor: owner,
    ownerPilotRenewal: second,
    ownerPilotRenewals: [third],
    ownerIndependentTrial: fourth,
    ownerIndependentLoginRenewal: renewal,
    projects: [
      {
        id: id.project,
        name: "anchor",
        workspacePath: id.workspace,
        worktreeId: "wt",
        terminalHandle: "th",
        harness: "codex",
        status: "active",
        appId: id.app,
        ownerId: projectOwner ?? id.owner,
        ownerChatId: id.chat,
        allowedChatIds: [id.chat],
      },
    ],
    messages: [],
    managedRuntimeRoutes: {
      version: 1,
      activations: APPROVALS.map((_, i) => routeRow(i)),
    },
  };
}

// The owner's authorization as Core's Feishu intake records it (runtime.mjs
// incoming: direction inbound, status received, source = the cleaned event).
function authorizationMessage(id, overrides = {}) {
  return {
    id: randomUUID(),
    projectId: id.project,
    direction: "inbound",
    kind: "message",
    text: ownerSettlementAuthorizationText,
    status: "received",
    createdAt: 1795792000000,
    source: {
      messageId: "om_auth",
      eventId: "ev_auth",
      source: "feishu",
      messageType: "text",
      chatType: "p2p",
      chatId: id.chat,
      actorId: id.owner,
      senderType: "user",
    },
    ...overrides,
  };
}

// The history inspectRetiredTail returns, fabricated for the pure tests.
function chainHistory(id) {
  return APPROVALS.map((approvalId, i) => ({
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
      operationId: i === 5 ? renewalOperation(id).operationId : legacyOperationId(i),
      evidence: BASE_PREDECESSOR,
    }),
  }));
}

// The physical six-row chain in a real ledger: five settled predecessors (the
// depth-3 row keeps its R9 uncertain turn and receipts) and the zero-submission
// auth_grant_deadline tail.
function seedChain(db, id) {
  db.prepare("INSERT OR IGNORE INTO agents VALUES(?, 'owner')").run(id.project);
  for (let i = 0; i < 6; i++) {
    const channel = ownerChannel(APPROVALS[i]);
    db.prepare("INSERT INTO channels(project,id,kind,main_agent) VALUES(?,?,'private','owner')")
      .run(id.project, channel);
    db.prepare("INSERT INTO conversations(id,project,channel,agent) VALUES(?, ?, ?, 'owner')")
      .run(`c${i}`, id.project, channel);
    db.prepare(
      "INSERT INTO managed_enrollments(id,conversation,approval,owner,authorization_version,workspace,profile,enabled_after) VALUES(?,?,?,?,1,?,'profile',0)",
    ).run(`e${i}`, `c${i}`, APPROVALS[i], id.owner, id.workspace);
    db.prepare(
      "INSERT INTO managed_enrollment_lifecycle(enrollment,state,reason) VALUES(?,'revoked','revoked')",
    ).run(`e${i}`);
    db.prepare(
      "INSERT INTO managed_launches(id,enrollment,owner,workspace,state,code,stop_receipt) VALUES(?,?,?,?,'stopped',NULL,?)",
    ).run(`l${i}`, `e${i}`, id.owner, id.workspace, `receipt:stopped-${i}`);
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
    ).run(`m${i}`, id.project, channel, `sk${i}`, `c${i}`, "owner", id.owner, `body ${i}`);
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
      ).run(id.owner, "receipt:stopped-3");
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
      projectId: id.project,
      channelId: channel,
      agentId: "owner",
      conversationId: `c${i}`,
      ownerId: id.owner,
      endpointId: id.app,
      actorId: id.owner,
      sourceKey: `sk${i}`,
      authorizationVersion: 1,
      approvalId: APPROVALS[i],
      approvalRevision: 1,
      appId: id.app,
      brand: "feishu",
      externalChatId: id.chat,
      chatType: "p2p",
      targetId: "owner",
      bindingRevision: id.bindingRevision,
    };
    const input = {
      sourceKey: `sk${i}`,
      authorizationVersion: 1,
      references: [],
      actorId: id.owner,
      body: `body ${i}`,
      target: { ownerId: id.owner, endpointId: id.app },
      sendTarget: {
        approvalId: APPROVALS[i],
        approvalRevision: 1,
        appId: id.app,
        brand: "feishu",
        externalChatId: id.chat,
        chatType: "p2p",
        targetId: "owner",
        bindingRevision: id.bindingRevision,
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
  installSuccessorLinkSchema(db);
  for (let i = 1; i < 6; i++) {
    const previous = inspectPredecessor(db, id.project, APPROVALS[i]);
    db.prepare(
      "INSERT INTO managed_owner_successor_operations(operation,predecessor,successor,evidence,original_approval,owner_source) VALUES(?,?,?,?,?,?)",
    ).run(
      i === 5 ? renewalOperation(id, previous.predecessor).operationId : legacyOperationId(i),
      `d${i - 1}`,
      `d${i}`,
      previous.predecessor,
      ownerPilotApprovalId,
      `sk${i}`,
    );
  }
}

function chainLedger(t, overrides = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-retired-review-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => {
    try { db.close(); } catch {}
  });
  const id = identities(overrides);
  seedChain(db, id);
  return { dir, ledgerFile, db, id };
}

// A whole-ledger digest: every row of every table, so "the read wrote nothing"
// and "the refusal wrote nothing" are measured, not assumed.
function ledgerDigest(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name);
    const hash = createHash("sha256");
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all())
        hash.update(JSON.stringify([table, row]));
    }
    return hash.digest("hex");
  } finally {
    db.close();
  }
}

async function tempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Teardown for the synthetic writer pairs (the loader-tailed `node -e`
// leader and its unique Context child, spawned with stdio ignore): SIGKILL
// the exact pair the fixture started and WAIT until both are gone before
// the teardown ends. The Context child is a GRANDCHILD — once the leader
// dies, launchd reparents it and nothing kills or reaps it implicitly, and
// its pidfile lives inside the temp HOME whose rm hook is registered FIRST
// (node:test runs t.after hooks in registration order), so the pid must be
// captured at fixture time and this function must never re-read the HOME.
// Identity guard: a pid is killed only while /bin/ps still names OUR
// context script (or, for the leader, still ends with the loader tail the
// fixture spawned) — a reused pid is never touched, it fails the teardown
// loudly instead. Failure paths: an already-reaped pid is skipped; a pid
// that outlives its grace window fails the teardown loudly; and when the
// leader died before it could write the pidfile (contextPid null), the
// child is still recovered by scanning /bin/ps for OUR exact mkdtemp-unique
// context path — never a broad pattern.
const pairAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// The Context child is reparented to launchd, which reaps it outside this
// process — a plain kill(pid,0) poll converges without our event loop.
const waitPairGone = (label, pid) => {
  for (let i = 0; i < 250 && pairAlive(pid); i++)
    spawnSync("/bin/sleep", ["0.02"]);
  if (pairAlive(pid))
    throw new Error(label + " (pid " + pid + ") outlived its teardown SIGKILL");
};
const commandLineOf = (pid) =>
  spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  }).stdout.trim();

async function killWriterPair({ leader, leaderArgvTail, contextPid, contextPath }) {
  if (leader) {
    const line = commandLineOf(leader.pid);
    if (line === "") {
      // The leader already exited — its exit event may already have fired,
      // so skip the wait below entirely.
    } else if (leaderArgvTail && !line.endsWith(leaderArgvTail)) {
      throw new Error(
        "the recorded writer pid " + leader.pid +
          " now names another process — not killed: " + line,
      );
    } else {
      // The leader is a DIRECT child: after SIGKILL it is a zombie until
      // this process's own event loop reaps it, so a kill(pid,0) poll would
      // never converge — await the ChildProcess 'exit' event instead.
      const exited = new Promise((resolve) => leader.once("exit", resolve));
      const timedOut = new Promise((resolve) => setTimeout(resolve, 5000).unref());
      leader.kill("SIGKILL");
      await Promise.race([exited, timedOut]);
      if (leader.exitCode === null && leader.signalCode === null)
        throw new Error(
          "the synthetic writer leader (pid " + leader.pid +
            ") outlived its teardown SIGKILL",
        );
    }
  }
  if (contextPid == null) {
    // The leader never wrote the pidfile: recover our child by its exact
    // mkdtemp-unique context path before the HOME's rm hook has fully run.
    const out = spawnSync("/bin/ps", ["-ax", "-ww", "-o", "pid=,command="], {
      encoding: "utf8",
    }).stdout;
    for (const row of out.split("\n")) {
      if (!row.includes(contextPath)) continue;
      const pid = Number(row.trimStart().split(/\s+/)[0]);
      if (Number.isFinite(pid) && pid !== process.pid) {
        process.kill(pid, "SIGKILL");
        waitPairGone("the synthetic Context child", pid);
      }
    }
    return;
  }
  const line = commandLineOf(contextPid);
  if (line === "") return; // already reaped (or a reaping-in-progress zombie with no argv)
  if (!line.includes(contextPath))
    throw new Error(
      "the captured Context pid " + contextPid +
        " now names another process — not killed: " + line,
    );
  process.kill(contextPid, "SIGKILL");
  waitPairGone("the synthetic Context child", contextPid);
}

async function storedState(t, state) {
  const dir = await tempDir(t, "cingcing-retired-core-");
  const file = join(dir, "state.json");
  await writeFileAsync(file, JSON.stringify(state));
  const store = new Store(file);
  await store.load();
  return { store, file };
}

const authorized = (id, options) => {
  const state = coreState(id, options);
  const message = authorizationMessage(id);
  state.messages.push(message);
  const input = {
    projectId: id.project,
    activationId: state.ownerIndependentLoginRenewal.operationId,
    authorizationMessageId: message.id,
  };
  return { state, message, input };
};

export {
  ConversationStore,
  DatabaseSync,
  Store,
  fileIdentity,
  inspectRetiredTail,
  independentLoginRenewal,
  ownerOperations,
  ownerSettlementAuthorization,
  reconcileRetiredOwnerTail,
  retiredOwnerTailRoute,
  ownerChannel,
  installSuccessorLinkSchema,
  inspectPredecessor,
  ownerApprovals,
  ownerPilotApprovalId,
  ownerSettlementAuthorizationText,
  createHash,
  randomUUID,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  copyFileSync,
  renameSync,
  readFile,
  writeFile,
  writeFileAsync,
  join,
  tmpdir,
  sha,
  EXPIRES,
  APPROVALS,
  legacyOperationId,
  BASE_PREDECESSOR,
  outcome,
  identities,
  renewalOperation,
  coreState,
  authorizationMessage,
  chainHistory,
  seedChain,
  chainLedger,
  ledgerDigest,
  tempDir,
  killWriterPair,
  storedState,
  authorized,
};
