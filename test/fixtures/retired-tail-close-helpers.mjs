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

// The synthetic writer pairs the prepare-after-handover / -settlement fixtures
// start (a loader-tailed `node -e` leader and its unique Context child, both
// spawned with stdio ignore) are owned as a kernel-tracked set: the leader is
// spawned DETACHED, so it heads its own process group — id = leader pid, every
// child it spawns inherits it, the id stays reserved while any member lives —
// and the teardown never looks outside that group nor trusts a command-line
// substring. Ownership, in order: the leader through its ChildProcess handle;
// the Context child through the identity captured while it was verifiably the
// leader's child running exactly the fixture's script (group, start time,
// exact command — a reused pid carries none of them); and whatever else the
// group still holds once the leader is gone, which is where a Context child
// whose pid was never captured (the leader died before the pidfile) is found
// after being reparented to launchd. A group member is signalled only when its
// command is EXACTLY the Context child's; anything else is left alone and
// reported. Nothing scans the whole process table.
const psEnv = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
const ps = (args) =>
  spawnSync("/bin/ps", ["-ww", ...args], { encoding: "utf8", env: psEnv }).stdout;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
// Exactly what the fixtures' leader spawns: `node <context-worker.mjs>`.
const contextCommand = (contextPath) => process.execPath + " " + contextPath;
// One ps row as the identity a pid carries: state, parent, group, start time
// (lstart — five words, one-second resolution) and the full command line.
const identityOf = (pid) => {
  const row = /^\s*(\S+)\s+(\d+)\s+(\d+)\s+(\w{3} +\w{3} +\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/m.exec(
    ps(["-p", String(pid), "-o", "stat=,ppid=,pgid=,lstart=,command="]),
  );
  return (
    row && {
      stat: row[1],
      ppid: Number(row[2]),
      pgid: Number(row[3]),
      lstart: row[4],
      command: row[5],
    }
  );
};
const killNow = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
// The Context child is launchd's once the leader is gone, so launchd reaps it
// and a kill(pid, 0) poll converges without this event loop's help.
async function waitReaped(pid, label) {
  for (let i = 0; i < 250 && alive(pid); i++) await pause(20);
  if (alive(pid))
    throw new Error(label + " (pid " + pid + ") outlived its teardown SIGKILL");
}

// The pair a fixture just started. The leader must already head its own
// process group (spawn it detached): the group is what the teardown later
// enumerates, so a leader without one is refused here, loudly, and killed.
function writerPair(leader, contextPath) {
  let pgid = 0;
  for (
    let i = 0;
    i < 100 && pgid !== leader.pid && leader.exitCode === null && leader.signalCode === null;
    i++
  ) {
    pgid = Number(ps(["-p", String(leader.pid), "-o", "pgid="]).trim());
    if (pgid !== leader.pid) spawnSync("/bin/sleep", ["0.02"]);
  }
  if (pgid !== leader.pid) {
    leader.kill("SIGKILL");
    throw new Error(
      "a writer pair's leader must head its own process group (spawn it detached): pid " +
        leader.pid + ", pgid " + pgid,
    );
  }
  return { leader, contextPath, pgid, contextPid: null, contextIdentity: null };
}

// Capture the Context child's identity while it is verifiably the leader's
// child running exactly the fixture's script. The teardown signals the pid
// again only while this identity still holds.
function captureWriterContext(pair, pid) {
  const row = identityOf(pid);
  if (!row || row.ppid !== pair.leader.pid || row.command !== contextCommand(pair.contextPath))
    throw new Error(
      "pid " + pid + " is not the writer pair's Context child (leader " + pair.leader.pid +
        "): " + (row ? "ppid " + row.ppid + " " + row.command : "no such process"),
    );
  pair.contextPid = pid;
  pair.contextIdentity = row;
}

async function killWriterPair(pair) {
  const { leader, pgid, contextPath, contextPid, contextIdentity } = pair;
  // The leader is a DIRECT child: its handle is the ownership — after its exit
  // the handle is gone and kill() is a no-op, so a reused pid is never
  // signalled. Await the exit event: as a zombie of ours it stays alive to
  // kill(pid, 0) until this very event loop reaps it.
  if (leader.exitCode === null && leader.signalCode === null) {
    const exited = new Promise((resolve) => leader.once("exit", resolve));
    let timer;
    leader.kill("SIGKILL");
    await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 5000)))]);
    clearTimeout(timer);
    if (leader.exitCode === null && leader.signalCode === null)
      throw new Error("the writer pair's leader (pid " + leader.pid + ") outlived its teardown SIGKILL");
  }
  const refused = [];
  // The Context child whose pid was captured: signalled only while it still
  // carries the identity captured when it was verifiably the leader's child;
  // a refused pid is not waited for either — it is not ours.
  if (contextPid !== null) {
    const row = identityOf(contextPid);
    const ours = row && row.pgid === contextIdentity.pgid && row.lstart === contextIdentity.lstart &&
      row.command === contextIdentity.command;
    if (row && row.stat[0] === "Z") await waitReaped(contextPid, "the writer pair's Context child"); // dead, launchd's reap pending
    else if (row && ours) {
      killNow(contextPid);
      await waitReaped(contextPid, "the writer pair's Context child");
    } else if (row)
      refused.push("the captured Context pid " + contextPid + " now names another process — not killed: " + row.command);
  }
  // What else the pair's own process group still holds — the kernel's answer
  // to "what did the leader spawn", closed under the leader's death.
  for (const line of ps(["-g", String(pgid), "-o", "pid=,stat=,command="]).split("\n")) {
    const member = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!member || member[2][0] === "Z") continue;
    const pid = Number(member[1]);
    if (pid === leader.pid || pid === process.pid) continue;
    if (member[3] !== contextCommand(contextPath)) {
      refused.push("process group " + pgid + " member " + pid + " is not the Context child — not killed: " + member[3]);
      continue;
    }
    killNow(pid);
    await waitReaped(pid, "the writer pair's Context child");
  }
  // Nothing of the group may remain.
  for (let i = 0; i < 250 && groupAlive(pgid); i++) await pause(20);
  if (groupAlive(pgid))
    throw new Error(
      "the writer pair's process group " + pgid + " still has members after teardown: " +
        ps(["-g", String(pgid), "-o", "pid=,stat=,command="]).trim() +
        (refused.length ? "\n" + refused.join("\n") : ""),
    );
  if (refused.length) throw new Error(refused.join("\n"));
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
  writerPair,
  captureWriterContext,
  killWriterPair,
  storedState,
  authorized,
};
