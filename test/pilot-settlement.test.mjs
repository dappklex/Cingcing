import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  independentApproval, independentLoginRenewal, ownerApproval, ownerApprovals,
  ownerChannel, ownerPilotApprovalId, ownerSuccessorApprovalId,
} from "../src/managed-owner-pilot-contract.mjs";
import { installSuccessorLinkSchema } from "../src/owner-pilot-successor-ledger.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";

// A real v6 ledger (ConversationStore's own migration) holding one pilot
// enrollment that was launched, stopped with a registry receipt and whose
// process exited with a receipt: the physical shape of a settled pilot.
function settledSite(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-pilot-settlement-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','owner'); INSERT INTO channels VALUES('p','dm:owner','private','owner');
    INSERT INTO conversations VALUES('c','p','dm:owner','owner');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'owner',1,'/tmp/ws','profile',0)").run(ownerPilotApprovalId);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_launches VALUES('l','e','owner','/tmp/ws','stopped','closed','receipt:stopped');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    ownerId: "owner",
    appId: "app",
    chatId: "oc_dm",
    bindingRevision: 1,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const activation = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    enrollmentId: "e",
    state: "blocked",
    code: "closed",
    scope: { projectId: "p" },
  };
  const state = (route = activation) => ({
    ownerPilotLedger: structuredClone(anchor),
    managedRuntimeRoutes: { version: 1, activations: [structuredClone(route)] },
  });
  const settle = (overrides = {}, route = activation) =>
    pilotSettlement({
      ledgerFile,
      state: state(route),
      projectId: "p",
      ...overrides,
    });
  return { dir, ledgerFile, db, anchor, activation, state, settle };
}

test("pilot settlement refuses the same project while it is truly active", t => {
  const site = settledSite(t);
  const { db, settle } = site;
  // Still enrolled and launched: no lifecycle end, launch running, process alive.
  db.exec(`DELETE FROM managed_enrollment_lifecycle;
    UPDATE managed_launches SET state='active', stop_receipt=NULL;
    UPDATE managed_processes SET exit_receipt=NULL;
    INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l');`);
  const active = settle();
  assert.equal(active.settled, false);
  assert.equal(active.code, "PILOT_ENROLLMENT_ACTIVE");
  assert.match(active.message, /not durably ended/);
  // The enrollment ended but the launch and its reservation are still live.
  db.exec("INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown')");
  assert.equal(settle().code, "PILOT_RESERVATION_LEFT");
  db.exec("DELETE FROM managed_workspace_reservations");
  assert.equal(settle().code, "PILOT_LAUNCH_ACTIVE");
  // Stopped launch, but its process never exited.
  db.exec("UPDATE managed_launches SET state='stopped'");
  assert.equal(settle().code, "PILOT_STOP_RECEIPT_MISSING");
  db.exec("UPDATE managed_launches SET stop_receipt='receipt:stopped'");
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
  // Everything released, but Core still routes the pilot activation.
  db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
  const routed = settle({}, { ...site.activation, state: "enabled" });
  assert.equal(routed.settled, false);
  assert.equal(routed.code, "PILOT_ROUTE_OPEN");
  // Core's closed route with an activation that is not the ledger enrollment.
  assert.equal(settle({}, { ...site.activation, enrollmentId: "other" }).code, "PILOT_ROUTE_OPEN");
  assert.equal(settle().settled, true);
});

test("pilot settlement refuses a release error and recovers only when the receipt is real", t => {
  const site = settledSite(t);
  const { db, settle } = site;
  assert.equal(settle().settled, true);
  db.exec("UPDATE managed_launches SET stop_receipt=NULL");
  assert.equal(settle().code, "PILOT_STOP_RECEIPT_MISSING");
  db.exec("UPDATE managed_launches SET stop_receipt='receipt:stopped'");
  assert.equal(settle().settled, true);
  db.exec("UPDATE managed_processes SET exit_receipt=NULL");
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
  db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
  assert.equal(settle().settled, true);
  db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l')");
  assert.equal(settle().code, "PILOT_RESERVATION_LEFT");
  db.exec("DELETE FROM managed_workspace_reservations");
  assert.equal(settle().settled, true);
});

test("pilot settlement refuses a lost or substituted old ledger", t => {
  const site = settledSite(t);
  const { dir, ledgerFile, settle } = site;
  // No ledger at all.
  const missing = settle({ ledgerFile: join(dir, "conversations.sqlite") + ".lost" });
  assert.equal(missing.code, "PILOT_LEDGER_MISSING");
  // A byte-identical copy at another path is still not the retained file.
  const other = join(dir, "other.sqlite");
  copyFileSync(ledgerFile, other);
  assert.equal(settle({ ledgerFile: other }).code, "PILOT_LEDGER_IDENTITY");
  // The retained file, but the anchor retained another file's identity.
  const foreign = site.state();
  foreign.ownerPilotLedger.ledgerFileId = pilotLedgerFileId(other);
  assert.equal(
    pilotSettlement({ ledgerFile, state: foreign, projectId: "p" }).code,
    "PILOT_LEDGER_IDENTITY",
  );
  // The anchor names another project.
  const elsewhere = site.state();
  elsewhere.ownerPilotLedger.projectId = "q";
  assert.equal(
    pilotSettlement({ ledgerFile, state: elsewhere, projectId: "p" }).code,
    "PILOT_ANCHOR_MISMATCH",
  );
  assert.equal(
    pilotSettlement({ ledgerFile, state: site.state(), projectId: "q" }).code,
    "PILOT_ANCHOR_MISMATCH",
  );
  // An older schema, and a ledger still being written.
  const older = join(dir, "older.sqlite");
  copyFileSync(ledgerFile, older);
  const old = new DatabaseSync(older);
  old.exec("PRAGMA user_version=5");
  old.close();
  assert.equal(settle({ ledgerFile: older }).code, "PILOT_LEDGER_SCHEMA");
  writeFileSync(ledgerFile + "-journal", "");
  t.after(() => rmSync(ledgerFile + "-journal", { force: true }));
  assert.equal(settle().code, "PILOT_LEDGER_UNSETTLED");
  rmSync(ledgerFile + "-journal");
  assert.equal(settle().settled, true);
});

test("pilot settlement accepts only the truly settled pilot, read-only, as the release seal does", t => {
  const site = settledSite(t);
  const { dir, ledgerFile, anchor, activation, state, settle } = site;
  const before = sha(readFileSync(ledgerFile));
  const result = settle();
  assert.equal(result.settled, true);
  assert.deepEqual(result.facts, {
    schema: 6,
    ledgerFileId: anchor.ledgerFileId,
    enrollmentId: "e",
    lifecycle: "disabled",
    anchorDigest: handoverDigest(anchor),
    activationsDigest: handoverDigest([activation]),
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.facts));
  assert.equal(sha(readFileSync(ledgerFile)), before);
  // The existing release determination agrees on the same ledger and state.
  assertAtomicPilotStopped({ stateDir: dir, projectId: "p" }, state());
  site.db.exec("UPDATE managed_processes SET exit_receipt=NULL");
  assert.throws(() => assertAtomicPilotStopped({ stateDir: dir, projectId: "p" }, state()), /cleanup unconfirmed/);
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
});

// The real anchor site's shape: not one route but a chain of owner routes,
// each admitted from the same owner chat on its own approval, each retired
// except the last. The ledger holds every row's settled enrollment, dispatch,
// stopped launch, exited processes and the successor link to its predecessor.
const chainApprovals = () => [
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
  ownerRenewalChainApproval(1),
  ownerRenewalChainApproval(2),
  independentApproval,
  independentLoginRenewal,
];
const ownerRenewalChainApproval = (n) => ownerApprovals[1 + n];

function chainedSite(t, { dropLink } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-pilot-chain-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','owner')`);
  const approvals = chainApprovals();
  for (const [i, approval] of approvals.entries()) {
    const channel = ownerChannel(approval);
    db.prepare("INSERT INTO channels VALUES('p',?,'private','owner')").run(channel);
    db.prepare("INSERT INTO conversations VALUES(?, ?, ?, 'owner')").run(`c${i}`, "p", channel);
    db.prepare(
      "INSERT INTO managed_enrollments VALUES(?,?,?,?,1,'/tmp/ws','profile',0)",
    ).run(`e${i}`, `c${i}`, approval, "owner");
    db.prepare("INSERT INTO managed_enrollment_lifecycle VALUES(?,'revoked','revoked')").run(`e${i}`);
    db.prepare(
      "INSERT INTO messages(id,project,channel,source_key,conversation,agent,actor,body) VALUES(?,?,?,?,?,'owner','owner','/cingcing-pilot 逐行原账')",
    ).run(`m${i}`, "p", channel, `sk${i}`, `c${i}`);
    db.prepare("INSERT INTO tasks VALUES(?,?,'queued')").run(`t${i}`, `m${i}`);
    db.prepare(
      "INSERT INTO managed_launches VALUES(?,?,'owner','/tmp/ws','stopped',NULL,?)",
    ).run(`l${i}`, `e${i}`, `receipt:stop-${i}`);
    db.prepare("INSERT INTO managed_processes VALUES(?,'app-server-key','app-server',?,?)")
      .run(`l${i}`, 4200 + i, `receipt:exit-app-${i}`);
    db.prepare("INSERT INTO managed_processes VALUES(?,'probe-key','probe',?,?)")
      .run(`l${i}`, 4300 + i, `receipt:exit-probe-${i}`);
    db.prepare(
      "INSERT INTO managed_dispatches VALUES(?,?,?,?,?,'{}',?,NULL,NULL,NULL,'store_unavailable')",
    ).run(`d${i}`, `e${i}`, `t${i}`, `m${i}`, `sk${i}`, `l${i}`);
  }
  installSuccessorLinkSchema(db);
  for (let i = 1; i < approvals.length; i++)
    if (i !== dropLink)
      db.prepare(
        "INSERT INTO managed_owner_successor_operations VALUES(?,?,?,?,?,?)",
      ).run(`link_${i}`, `d${i - 1}`, `d${i}`, `evd_${i}`, ownerPilotApprovalId, `sk${i}`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    ownerId: "owner",
    appId: "app",
    chatId: "oc_dm",
    bindingRevision: 1,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const route = (approval, i) => ({
    activationId: `op_${i}`,
    approvalId: approval,
    enrollmentId: `e${i}`,
    state: "blocked",
    code: "closed",
    actorId: "owner",
    targetId: "owner",
    scope: { projectId: "p", channelId: ownerChannel(approval), agentId: "owner" },
    endpoint: { appId: "app", ownerId: "owner", endpointId: "app" },
    bindingRevision: 1,
    sourceAudience: { chatType: "p2p", externalChatId: "oc_dm" },
    workspaceRealpath: "/tmp/ws",
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "owner-readonly-v1",
    costApprovalId: [independentApproval, independentLoginRenewal].includes(approval)
      ? independentApproval
      : ownerPilotApprovalId,
    sources: [
      {
        state: "admitted",
        route: "managed",
        code: "managed_admitted",
        dispatchId: `d${i}`,
        sourceKey: `sk${i}`,
        eventId: `ev_${i}`,
        inputDigest: `dg_${i}`,
      },
    ],
  });
  const state = (activations) => ({
    ownerPilotLedger: structuredClone(anchor),
    managedRuntimeRoutes: {
      version: 1,
      activations: (activations ?? approvals.map(route)).map(r => structuredClone(r)),
    },
  });
  const settle = (overrides = {}, activations) =>
    pilotSettlement({ ledgerFile, state: state(activations), projectId: "p", ...overrides });
  return { dir, ledgerFile, db, anchor, approvals, route, state, settle };
}

test("pilot settlement seals the whole owner route chain against the original ledger, read-only", t => {
  const site = chainedSite(t);
  const { ledgerFile, anchor, approvals, route, settle } = site;
  const before = sha(readFileSync(ledgerFile));
  const result = settle();
  assert.equal(result.settled, true);
  assert.deepEqual(result.facts, {
    schema: 6,
    ledgerFileId: anchor.ledgerFileId,
    enrollmentId: "e0",
    lifecycle: "revoked",
    anchorDigest: handoverDigest(anchor),
    activationsDigest: handoverDigest(approvals.map((a, i) => route(a, i))),
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.facts));
  assert.equal(sha(readFileSync(ledgerFile)), before);
  // The red case stays red: an enabled chain tail is an open pilot route,
  // closing the older rows does not settle the pilot.
  const open = site.state();
  Object.assign(open.managedRuntimeRoutes.activations.at(-1), { state: "enabled", code: "enabled" });
  assert.equal(settle(undefined, open.managedRuntimeRoutes.activations).code, "PILOT_ROUTE_OPEN");
  // Nor does a middle row left unclosed.
  const middle = site.state();
  Object.assign(middle.managedRuntimeRoutes.activations[2], { state: "enabled", code: "enabled" });
  assert.equal(settle(undefined, middle.managedRuntimeRoutes.activations).code, "PILOT_ROUTE_OPEN");
});

test("every chain row must be the ledger's own row, with its receipts and lineage", t => {
  const site = chainedSite(t);
  const { db, settle } = site;
  const mutate = (i, change) => {
    const routes = site.state().managedRuntimeRoutes.activations;
    Object.assign(routes[i], change);
    return settle(undefined, routes);
  };
  // A route pointing at another enrollment's row is not the original ledger.
  assert.equal(mutate(2, { enrollmentId: "e3" }).code, "PILOT_CHAIN_MISMATCH");
  // A route whose admitted dispatch is not the ledger's dispatch.
  assert.equal(
    mutate(3, { sources: [{ ...site.route(site.approvals[3], 3).sources[0], dispatchId: "dX" }] }).code,
    "PILOT_CHAIN_MISMATCH",
  );
  // A missing successor link breaks the chain's own lineage.
  const unlinked = chainedSite(t, { dropLink: 5 });
  assert.equal(unlinked.settle().code, "PILOT_CHAIN_MISMATCH");
  // A chain row whose enrollment never durably ended.
  db.exec("DELETE FROM managed_enrollment_lifecycle WHERE enrollment='e2'");
  assert.equal(settle().code, "PILOT_ENROLLMENT_ACTIVE");
  db.prepare("INSERT INTO managed_enrollment_lifecycle VALUES('e2','revoked','revoked')").run();
  // An owner enrollment outside the chain is not part of the settled history.
  const extra = ownerApprovals[4];
  db.prepare("INSERT INTO channels VALUES('p',?,'private','owner')").run(ownerChannel(extra));
  db.prepare("INSERT INTO conversations VALUES('cx','p',?,'owner')").run(ownerChannel(extra));
  db.prepare(
    "INSERT INTO managed_enrollments VALUES('ex','cx',?,'owner',1,'/tmp/ws','profile',0)",
  ).run(extra);
  assert.equal(settle().code, "PILOT_CHAIN_MISMATCH");
  db.exec("DELETE FROM managed_enrollments WHERE id='ex'; DELETE FROM conversations WHERE id='cx'");
  assert.equal(settle().settled, true);
});

test("chain settlement still demands the executor's receipts and refuses foreign routes", t => {
  const site = chainedSite(t);
  const { db, settle } = site;
  assert.equal(settle().settled, true);
  db.exec("UPDATE managed_processes SET exit_receipt=NULL WHERE launch='l3' AND role='probe'");
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
  db.exec("UPDATE managed_processes SET exit_receipt='receipt:exit-probe-3' WHERE launch='l3' AND role='probe'");
  db.exec("UPDATE managed_launches SET state='active', stop_receipt=NULL WHERE id='l1'");
  assert.equal(settle().code, "PILOT_LAUNCH_ACTIVE");
  db.exec("UPDATE managed_launches SET state='stopped', stop_receipt='receipt:stop-1' WHERE id='l1'");
  db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l1')");
  assert.equal(settle().code, "PILOT_RESERVATION_LEFT");
  db.exec("DELETE FROM managed_workspace_reservations");
  assert.equal(settle().settled, true);
  // A route that is not an owner pilot route is not part of this history.
  const foreign = site.state();
  foreign.managedRuntimeRoutes.activations.push({
    activationId: "op_other",
    approvalId: "unrelated-approval",
    enrollmentId: "ex",
    state: "blocked",
    code: "closed",
    scope: { projectId: "r", channelId: "private:owner", agentId: "owner" },
    sources: [{ state: "admitted", dispatchId: "dz" }],
  });
  assert.equal(
    settle(undefined, foreign.managedRuntimeRoutes.activations).code,
    "PILOT_ROUTE_OPEN",
  );
  // A gap in the depths is not the whole chain.
  const gap = site.state();
  gap.managedRuntimeRoutes.activations.splice(3, 1);
  assert.equal(settle(undefined, gap.managedRuntimeRoutes.activations).code, "PILOT_ROUTE_OPEN");
  // Ownership: only owner approvals may appear at all.
  assert.ok(site.state().managedRuntimeRoutes.activations.every(r => ownerApproval(r.approvalId)));
});
