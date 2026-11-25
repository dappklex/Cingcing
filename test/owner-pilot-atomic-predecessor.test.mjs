import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { assertAtomicPortOwner } from "../scripts/release/owner-pilot-site.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";

test("atomic handoff requires the exact old listener and observes release", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cingcing-r5-listener-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const {ports} = await createOwnerDomainResolver({}).resolveOwnerDomain({ namespaceOwnerRoot: dir, stateDirectory: dir });
  const server = net.createServer();
  await new Promise((ok, fail) => {server.once("error", fail); server.listen(ports[0], "127.0.0.1", ok);});
  try {
    assertAtomicPortOwner(ports, process.pid);
    assert.throws(() => assertAtomicPortOwner(ports, process.ppid));
    assert.throws(() => assertAtomicPortOwner(ports), /occupied/);
  } finally { await new Promise(r => server.close(r)); }
  assertAtomicPortOwner(ports);
});

test("same approval stays charged through a v6 handoff and every live phase blocks stop", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "cingcing-r5-stop-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(stateDir, "conversations.sqlite"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE conversations(id,project); CREATE TABLE managed_enrollments(id,conversation,approval);
    CREATE TABLE managed_enrollment_lifecycle(enrollment,state); CREATE TABLE managed_workspace_reservations(workspace);
    CREATE TABLE managed_launches(state,stop_receipt); CREATE TABLE managed_processes(exit_receipt);
    CREATE TABLE managed_restricted_logins(enrollment); INSERT INTO conversations VALUES('c','project');`);
  const site = {stateDir,projectId:"project"}, state = {};
  const check = () => assertAtomicPilotStopped(site, state);
  check();
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?)").run(ownerPilotApprovalId);
  assert.throws(check, /Unmatched/);
  const route = {enrollmentId:"e", approvalId:ownerPilotApprovalId, state:"enabled"};
  state.ownerPilotLedger = {approvalId: ownerPilotApprovalId};
  state.managedRuntimeRoutes = {activations:[route]};
  assert.throws(check, /not durably ended/);
  db.exec("INSERT INTO managed_restricted_logins VALUES('e'); INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled')");
  assert.throws(check, /not durably ended/);
  route.state = "blocked";
  db.exec("INSERT INTO managed_processes VALUES(NULL)");
  assert.throws(check, /cleanup unconfirmed/);
  db.exec("UPDATE managed_processes SET exit_receipt='stopped'");
  check();
  assert.equal(db.prepare("SELECT count(*) AS n FROM managed_restricted_logins").get().n, 1);
});
