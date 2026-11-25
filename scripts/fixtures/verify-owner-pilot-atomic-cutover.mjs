// Real publisher actions in private directories. Only the site's Orca observations are simulated.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ConversationStore } from "../../src/conversation-store.mjs";
import { ownerPilotApprovalId } from "../../src/managed-owner-pilot-contract.mjs";
import { CODEX_RESTRICTED_170_LAUNCH } from "../../src/codex-restricted-app-server-profile.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { identity, loader, originalProcess, sha } from "../release/owner-pilot-site.mjs";
const script = fileURLToPath(new URL("../stage-owner-pilot.mjs", import.meta.url));
const json = (file, value) => writeFileSync(file, JSON.stringify(value), {mode:0o600});

for (const attempted of [false, true]) test(`sealed R5 to R6 to ordinary v6, R6 entered=${attempted}`, t => {
  return exercise(t, attempted);
});
async function exercise(t, attempted) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-atomic-cutover-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const stateDir = join(root,"data"), hostProfile = join(root,"profile");
  mkdirSync(stateDir); mkdirSync(join(hostProfile,"plugins-data"),{recursive:true});
  writeFileSync(join(hostProfile,"plugins-data/audit.log"), ["attempt","ok"].map(outcome =>
    JSON.stringify({actor:"plugin:local.cingcing",method:"secrets.set",summary:"fixture",outcome})).join("\n"));
  const sql = join(stateDir,"conversations.sqlite");
  const store = new ConversationStore(sql);
  const scope = {projectId:"project",channelId:"private",agentId:"owner"};
  store.registerAgent({projectId:"project",agentId:"owner"});
  store.registerChannel({projectId:"project",channelId:"private",kind:"private",mainAgentId:"owner"});
  store.append(scope,{sourceKey:"r5-final-input", actorId:"fixture-owner", targetAgentId:"owner",body:"fixture"});
  store.close();
  const db = new DatabaseSync(sql);
  const conversation = db.prepare("SELECT id FROM conversations LIMIT 1").get().id;
  db.prepare("INSERT INTO managed_enrollments VALUES(?,?,?,?,?,?,?,?)").run("e",conversation,ownerPilotApprovalId,"owner",1,root,"fixture",0);
  db.exec("INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown')");
  db.close();
  new DatabaseSync(sql+".owner.sqlite").close();
  const sqliteId = identity(sql), ownerId = "fixture-owner", workspacePath = root, terminalHandle = "term", appId = "app";
  const decisions = [
    ["e9b86a3d-495f-4114-9b3e-8cc4eb794881","current_subscription_readonly"],
    ["38c2f6b4-6d13-4289-836a-d664870e89be","allow_same_account_ephemeral_login"],
  ].map(([id,choice]) => ({id,choice,projectId:"project",status:"resolved",version:1,resolvedBy:ownerId,target:{workspacePath,terminalHandle},messageId:id}));
  const state = {projects:[{id:"project",status:"active",workspacePath,terminalHandle,appId,ownerId,bindingRevision:1,allowedChatIds:[]}],decisions,
    messages:decisions.map(d=>({id:d.id,projectId:"project",kind:"decision",direction:"inbound",source:{actorId:ownerId,chatId:"dm",messageId:d.id,value:{decisionId:d.id}}})),
    deliveries:[{id:"r5-uncertain",status:"uncertain"}],events:[],
    managedRuntimeRoutes:{activations:[{approvalId:ownerPilotApprovalId,enrollmentId:"e",state:"blocked"}]},
    ownerPilotLedger:{approvalId:ownerPilotApprovalId,projectId:"project",appId,ownerId,chatId:"dm",bindingRevision:1,ledgerFileId:sha(sqliteId)}};
  json(join(stateDir,"state.json"),state);
  json(join(stateDir,"credential-intents.json"),{version:1,keys:{}});
  const pid=Number(execFileSync(process.execPath,["-e","console.log(process.pid)"]));
  const common = {initialSchema:6, stateDir, sqliteId, stateDirId:identity(stateDir,true),home:root,hostProfile,projectId:"project",
    scopeDigest:sha(JSON.stringify(["project",appId,ownerId,"dm",1])),runtimeId:"fixture",hostPid:process.pid,
    hostProcess:originalProcess(process.pid),oldWorker:pid,oldContext:pid,loaderHash:sha(readFileSync(loader)),cliHash:sha("cli"),
    restrictedExecutable:CODEX_RESTRICTED_170_LAUNCH.executableIdentity};
  const previous = join(root,"previous");
  mkdirSync(previous);
  const previousId=identity(previous,true);
  const makeSite=(name, extra)=>{
    const stage=join(root,name),candidate=join(stage,"candidate"),fallback=join(stage,"rollback");
    for(const folder of [candidate,fallback]) {mkdirSync(folder,{recursive:true});writeFileSync(join(folder,"cli.mjs"),"cli");}
    const spec={...common,stage,candidate,candidateId:identity(candidate,true),fallback,backup:join(stage,"stopped-backup"),retiredCandidate:join(stage,"retired-pilot-root"),...extra};
    json(join(stage,"site.json"),spec);
    const inventory={"cli.mjs":sha("cli")};json(join(stage,"artifacts.json"),{candidate:inventory,rollback:inventory});
    return spec;
  };
  const r5=makeSite("r5",{oldRoot:previous,oldRootId:previousId,retiredRoot:join(root,"retired-ordinary")});
  renameSync(previous,r5.retiredRoot);
  const {ports}=await createOwnerDomainResolver({}).resolveOwnerDomain({namespaceOwnerRoot:stateDir,stateDirectory:stateDir});
  const r6=makeSite("r6",{oldRoot:r5.candidate,oldRootId:r5.candidateId,retiredRoot:r5.retiredCandidate,atomicPredecessor:{stage:r5.stage,ports}});
  function record(spec) {
    json(join(spec.stage,"candidate-attempt.json"),{pid,hostPid:process.pid});
    json(join(spec.stage,"candidate-writer.json"),{pid,contextPid:pid,sqliteId,stage:spec.stage});
  }
  const preload = join(root,"offline-orca.mjs");
  writeFileSync(preload,`import cp from "node:child_process";import {syncBuiltinESMExports} from "node:module";
    const original=cp.execFileSync;cp.execFileSync=(exe,args,...rest)=>exe!=="/Applications/Orca.app/Contents/Resources/bin/orca"
    ?original(exe,args,...rest):JSON.stringify({ok:true,result:args[0]==="status"?{app:{pid:${process.pid}},runtime:{runtimeId:"fixture"}}:
    args[1]==="list"?{plugins:[]}:{result:{worker:{startup:"complete"}}}});syncBuiltinESMExports();`);
  const run=(spec,action,...args)=>execFileSync(process.execPath,["--import",preload,script,action,spec.stage,...args],{encoding:"utf8",stdio:"pipe"});
  record(r5);
  renameSync(r5.candidate,r5.retiredCandidate);
  run(r5,"seal-rollback");
  run(r6,"seal","--stable-administrator-inputs","--no-independent-config-server");
  if(attempted){
    record(r6);
    state.deliveries.push({id:"late-r6",status:"queued"});json(join(stateDir,"state.json"),state);
    const fresh=new ConversationStore(sql);fresh.append(scope,{sourceKey:"r6-input",actorId:ownerId,targetAgentId:"owner",body:"fixture"});fresh.close();
  }
  renameSync(r6.candidate,r6.retiredCandidate);
  run(r6,"seal-rollback");
  assert.equal(JSON.parse(readFileSync(join(r6.stage,"postpilot-backup/handoff.json"))).attempted,attempted);
  const result=JSON.parse(run(r6,"reconcile"));
  assert.equal(result.schema,6);assert.equal(result.sourceIdsPreserved,true);
  assert.equal(identity(sql),sqliteId);
}
