import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { assertAtomicHandoff, assertAtomicPortOwner, sha } from "../scripts/release/owner-pilot-site.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";

test("atomic handoff requires the exact old listener and observes release", {skip:process.platform !== "darwin"}, async t => {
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

test("R5 stopped-state seal binds the exact writer, full v6 state and ordinary fallback history", t => {
  const stage = mkdtempSync(join(tmpdir(), "cingcing-r5-postpilot-"));
  t.after(() => rmSync(stage, {recursive:true,force:true}));
  const stateDir = join(stage,"data"), post = join(stage,"postpilot-backup");
  mkdirSync(stateDir); mkdirSync(post);
  const json = (path, value) => writeFileSync(path, JSON.stringify(value));
  const spec = {oldWorker:10,oldContext:11,hostPid:9,sqliteId:"original",runtimeId:"runtime",stateDir,atomicPredecessor:{stage}};
  json(join(stage,"candidate-attempt.json"), {pid:10,hostPid:9});
  const writer = {stage,pid:10,contextPid:11,sqliteId:"original"};
  json(join(stage,"candidate-writer.json"), writer);
  const files = {};
  const db = new DatabaseSync(join(stateDir,"conversations.sqlite"));
  db.exec("PRAGMA user_version=6; CREATE TABLE received(id); INSERT INTO received VALUES('last-r5-intake')");
  db.close();
  json(join(stateDir,"state.json"), {deliveries:[{status:"uncertain"}]});
  json(join(stateDir,"credential-intents.json"), {version:1,keys:{}});
  for (const f of ["state.json","credential-intents.json","conversations.sqlite"]) {
    copyFileSync(join(stateDir,f),join(post,f));
    files[f] = sha(readFileSync(join(post,f)));
  }
  json(join(post,"handoff.json"),{stage,runtimeId:"runtime",schema:6,attempted:true,files});
  const check = () => assertAtomicHandoff(spec);
  check();
  json(join(stateDir,"state.json"), {deliveries:[]});
  assert.throws(check, /Handoff backup/);
  copyFileSync(join(post,"state.json"),join(stateDir,"state.json"));
  json(join(stage,"candidate-writer.json"), {...writer,contextPid:12});
  assert.throws(check, /R5 writer/);
  json(join(stage,"candidate-writer.json"), writer);
  json(join(stage,"fallback-established.json"), {});
  assert.throws(check, /no longer current/);
});
