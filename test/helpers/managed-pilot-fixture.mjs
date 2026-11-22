// Synthetic metadata in real private Core/Tracker/Owner fixtures. No auth/model.
import {mkdtemp, mkdir, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store, createProject} from '../../src/core.mjs';
import {createAuthorityTracker} from '../../src/authority-tracker.mjs';
import {createOwnerDomainResolver} from '../../src/plugin-owner-domain.mjs';
import {acquirePluginOwner} from '../../src/plugin-owner.mjs';
import {createManagedPilotProfiles} from '../../src/managed-pilot-profile.mjs';
import {createManagedPilotAuthority} from '../../src/managed-pilot-authority.mjs';
const then = Promise.prototype.then;
export function deferred({pin = true} = {}) {
  let resolve, reject;
  const promise = new Promise((a,b) => {resolve=a;reject=b;});
  if(pin) Object.defineProperty(promise,'constructor',{value:Object.freeze({[Symbol.species]:Promise})});
  Reflect.apply(then,promise,[()=>{},()=>{}]);
  return {promise,resolve,reject};
}
export const flush = async () => {for(let i=0;i<12;i++) await Promise.resolve();};
export function profileRecord(patch = {}) {
  return {profileId:'profile',revision:1,provider:'codex',providerVersion:'0.167.0',
    executableIdentity:{realpath:'/nonexistent/fixture-owned-codex',sha256:'a'.repeat(64)},
    modelId:'fixture-model-fixed',contractVersion:'contract-v1',contract:'Read only the current authorized conversation.',
    accountRef:'account-local-ref',authMethodId:'codex-device-code-ephemeral-v1',costApprovalId:'cost-local-ref',...patch};
}
export async function createPilotFixture(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(),'cingcing-pilot-local-'));
  const producers = new Set(), cleanup = [];
  let owner, tracker, valid = true, onVerify = () => {};
  const namespace = join(base,'namespace'), stateDirectory = join(base,'state');
  await mkdir(join(base,'workspace'));
  const workspace = await realpath(join(base,'workspace'));
  const platform = Object.freeze({}), migration = Object.freeze({});
  const resolver = createOwnerDomainResolver({verifyPlatformEvidence(p){onVerify(); return valid && p===platform;},verifyMigrationEvidence:p=>valid && p===migration});
  const domain = await resolver.resolveOwnerDomain({namespaceOwnerRoot:namespace,stateDirectory});
  const qualification = resolver.qualifyOwnerDomain({domain,platformEvidence:platform,migrationEvidence:migration});
  const shutdown = {stopAdmission(){for(const p of producers) void p.close();},async drainOwnedWork(){for(const p of producers) await p.close();},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}};
  try {owner = await acquirePluginOwner({domain,qualification,shutdown});}
  catch(e){if(e.code==='owner_busy') t.diagnostic?.('initial owner_busy; no fallback, occupant kill or acquisition retry'); await rm(base,{recursive:true,force:true}); throw e;}
  const store = new Store(join(stateDirectory,'state.json')); await store.load();
  const project = createProject({id:'p',name:'Synthetic project',workspacePath:workspace,worktreeId:'worktree',terminalHandle:'terminal',appId:'app',ownerId:'human',allowedChatIds:['group'],...options.project});
  await store.transact(s=>s.projects.push(project));
  tracker=createAuthorityTracker(store);
  const profiles=createManagedPilotProfiles({records:[profileRecord()]});
  const record={approvalId:'approval',approvalRevision:1,status:'approved',decisionRef:'local-metadata-not-operator-proof',
    scope:{projectId:'p',channelId:'private:chat',agentId:'owner'},sourceAudience:{externalChatId:'chat',chatType:'p2p'},
    actorId:'human',endpoint:{endpointId:'endpoint-local-ref',appId:'app',brand:'feishu',ownerId:'human'},
    targetId:'owner',bindingRevision:0,workspaceRealpath:workspace,profileId:'profile',profileRevision:1,
    contractVersion:'contract-v1',costApprovalId:'cost-local-ref',maximumExplicitSubmissions:2};
  const retireCalls=[];
  const f={base,workspace,store,tracker,owner,domain,qualification,profiles,record,retireCalls,
    setVerify(fn){onVerify=fn;},invalidateDomain(){valid=false;},
    make(patch={}){
      const p=createManagedPilotAuthority({store,tracker,owner,domain,profiles,approvedRecords:[record],retire(projection,reason){retireCalls.push({projection,reason});},...patch});
      producers.add(p); return p;
    },
    async close(){for(const p of producers) await p.close();tracker.close();await owner.close();await rm(base,{recursive:true,force:true});},
  };
  if(options.make!==false) f.producer=f.make();
  t.after?.(async()=>{for(const fn of cleanup) await fn();await f.close();});
  return f;
}

// Standalone negative fixtures keep deliberately irrecoverable Owner failure
// pins out of the parent test process. A normal child exit is test teardown,
// never a successful Owner.close/physical cleanup receipt.
if(process.argv[2]==='retire-probe'){
  const scenario=process.argv[3];
  const allowed=['reject','raw-thenable','mutable-fulfilled','poisoned','all-after-failure'];
  let f;
  try{
    if(!allowed.includes(scenario))throw Error('invalid test scenario');
    f=await createPilotFixture({}, {make:false});let thenCalls=0,calls=0;
    const r2={...f.record,approvalId:'second',scope:{...f.record.scope,channelId:'private:other'},sourceAudience:{externalChatId:'other',chatType:'p2p'}};
    const a=f.make({approvedRecords:scenario==='all-after-failure'?[f.record,r2]:[f.record],retire(){
      calls++;
      if(scenario==='all-after-failure'){if(calls===1)throw Error('synthetic private retire exception');return;}
      if(scenario==='raw-thenable')return {then(){thenCalls++;}};
      if(scenario==='poisoned'){
        const d=deferred({pin:false});d.reject(Error('synthetic private rejection'));
        Object.defineProperty(d.promise,'constructor',{get(){throw Error('synthetic constructor poison');}});return d.promise;
      }
      const d=deferred();
      if(scenario==='reject')d.reject(Error('synthetic private rejection'));
      else{const value={};d.resolve(value);value.then=()=>{thenCalls++;};}
      return d.promise;
    }});
    const p=a.capture({approvalId:'approval'});
    if(scenario==='all-after-failure')a.capture({approvalId:'second'});
    let retireCode;
    try{await (scenario==='all-after-failure'?a.close():a.retire(p,'operator_stop'));}catch(e){retireCode=e.code;}
    await flush();let ownerCode;
    try{await f.owner.close();}catch(e){ownerCode=e.code;}
    let busy=false;
    const shutdown={stopAdmission(){},async drainOwnedWork(){},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}};
    try{const unexpected=await acquirePluginOwner({domain:f.domain,qualification:f.qualification,shutdown});await unexpected.close();}
    catch(e){busy=e.code==='owner_busy';}
    process.stdout.write(JSON.stringify({base:f.base,retireCode,ownerCode,busy,thenCalls,calls}));
    process.exit(retireCode==='PILOT_RETIRE_UNCONFIRMED' && busy && thenCalls===0 ? 0:1);
  }catch(e){process.stdout.write(JSON.stringify({failed:true,code:['owner_busy','owner_bind_failed'].includes(e?.code)?e.code:'fixture_failed',...(f?{base:f.base}:{})}));process.exit(1);}
}
