import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,rm,mkdtemp} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAuthorityTracker} from '../src/authority-tracker.mjs';
import {Store} from '../src/core.mjs';
import {createManagedPilotAuthority,assertManagedPilotApprovalCurrent,assertManagedPilotAuthorityAssociation} from '../src/managed-pilot-authority.mjs';
import {createManagedPilotProfiles} from '../src/managed-pilot-profile.mjs';
import {createPilotFixture,profileRecord,deferred,flush} from './helpers/managed-pilot-fixture.mjs';
const changed={code:'AUTHORITY_CHANGED'};
test('implicit owner, omitted brand and revision0 use actual Core/Tracker/Owner without minting live eligibility',async t=>{
  const f=await createPilotFixture(t), a=f.producer, proof=a.capture({approvalId:'approval'}), p=a.assertCurrent(proof);
  assert.equal(Object.isFrozen(proof),true);assert.deepEqual(Object.keys(proof),[]);
  assert.equal(p.scope.agentId,'owner');assert.equal(p.endpoint.brand,'feishu');assert.equal(p.bindingRevision,0);
  assert.equal(p.liveEligibility,'unqualified');assert.equal(p.operatorProvenance,'unqualified');assert.equal(p.runtimeSourceProvenance,'unqualified');
  assert.equal(assertManagedPilotApprovalCurrent({producer:a,proof}),p);
  assert.equal(Object.hasOwn(f.store.snapshot().projects[0],'brand'),false);assert.equal(Object.hasOwn(f.store.snapshot().projects[0],'ownerChatId'),false);
  assert.equal((await readFile(f.store.file,'utf8')).includes('approval'),false);
  assert.equal(a.capture({approvalId:'approval'}),proof);
});
test('shape-correct/foreign/copied proofs and producer facades never pass provenance',async t=>{
  const f=await createPilotFixture(t), a=f.producer, proof=a.capture({approvalId:'approval'}), other=f.make();
  for(const p of [{},JSON.parse(JSON.stringify(proof)),null]) assert.throws(()=>a.assertCurrent(p),changed);
  assert.throws(()=>other.assertCurrent(proof),changed);
  assert.throws(()=>assertManagedPilotApprovalCurrent({producer:{assertCurrent:()=>a.assertCurrent(proof)},proof}),changed);
  assert.throws(()=>assertManagedPilotApprovalCurrent({producer:a,proof:{...proof}}),changed);
});
test('group allowlist committed A-B-A retires record permanently, not just old proof',async t=>{
  const f=await createPilotFixture(t,{make:false}), record={...f.record,scope:{...f.record.scope,channelId:'group:group'},sourceAudience:{externalChatId:'group',chatType:'group'}},a=f.make({approvedRecords:[record]}),p=a.capture({approvalId:'approval'});
  await f.store.transact(s=>{s.projects[0].allowedChatIds=[];});await f.store.transact(s=>{s.projects[0].allowedChatIds=['group'];});
  assert.throws(()=>a.assertCurrent(p),changed);assert.throws(()=>a.capture({approvalId:'approval'}),changed);assert.equal(f.retireCalls.length,1);
});
for(const [field,other] of [['ownerId','other-human'],['appId','other-app'],['brand','lark'],['apiEndpoint','https://example.invalid'],['workspacePath','/changed-workspace'],['bindingRevision',1],['status','paused'],['terminalHandle','other-terminal'],['worktreeId','other-worktree']]) {
  test(`committed ${field} change/revert cannot revive original association`,async t=>{
    const f=await createPilotFixture(t),a=f.producer,p=a.capture({approvalId:'approval'}),old=f.store.snapshot().projects[0][field];
    await f.store.transact(s=>{s.projects[0][field]=other;});await f.store.transact(s=>{if(old===undefined)delete s.projects[0][field];else s.projects[0][field]=old;});
    assert.throws(()=>a.assertCurrent(p),changed);assert.throws(()=>a.capture({approvalId:'approval'}),changed);
  });
}
test('health-only changes and failed real Store commit do not revoke current proof',async t=>{
  const f=await createPilotFixture(t),a=f.producer,p=a.capture({approvalId:'approval'});
  await f.store.transact(s=>{s.projects[0].connectionStatus='error';});
  const path=f.store.file;await writeFile(join(f.base,'not-directory'),'synthetic');f.store.file=join(f.base,'not-directory','state.json');
  await assert.rejects(f.store.transact(s=>{s.projects[0].appId='wrong';}));f.store.file=path;
  assert.equal(a.assertCurrent(p).profile.revision,1);assert.equal(f.retireCalls.length,0);
});
test('mandatory status is absorbing and transitions cannot import replacement identity/revision',async t=>{
  const f=await createPilotFixture(t),a=f.producer,p=a.capture({approvalId:'approval'});
  assert.equal(a.transition({approvalId:'approval',status:'approved'}).status,'approved');
  assert.equal(a.transition({approvalId:'approval',status:'disabled'}).status,'disabled');assert.throws(()=>a.assertCurrent(p),changed);
  assert.equal(a.transition({approvalId:'approval',status:'disabled'}).status,'disabled');
  assert.throws(()=>a.transition({approvalId:'approval',status:'approved'}),changed);
  assert.equal(a.transition({approvalId:'approval',status:'revoked'}).status,'revoked');
  assert.equal(a.transition({approvalId:'approval',status:'revoked'}).status,'revoked');
  assert.throws(()=>a.transition({approvalId:'approval',status:'disabled'}),changed);
  assert.throws(()=>a.transition({...f.record,status:'approved',approvalRevision:2}),{code:'PILOT_INVALID_APPROVAL'});
  assert.throws(()=>a.capture({approvalId:'approval'}),changed);assert.equal(f.retireCalls.length,1);
});
test('constructor disabled/revoked records stay readable through idempotent status and can never enable',async t=>{
  const f=await createPilotFixture(t,{make:false});
  for(const status of ['disabled','revoked']) {
    const a=f.make({approvedRecords:[{...f.record,status}]});assert.equal(a.transition({approvalId:'approval',status}).status,status);
    assert.throws(()=>a.capture({approvalId:'approval'}),changed);assert.throws(()=>a.transition({approvalId:'approval',status:'approved'}),changed);
  }
});
test('Owner/domain and original Tracker/registry cannot be replaced by a matching JSON facade',async t=>{
  const f=await createPilotFixture(t,{make:false});
  for(const patch of [{owner:{assertActive(){}}},{domain:{...f.domain}},{tracker:{capture:()=>({}),assertCurrent:()=>f.store.snapshot().projects[0]}},{profiles:{get:()=>profileRecord()}}]) assert.throws(()=>f.make(patch),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
});
test('exact approval schema refuses unknown/missing status, actor/target/revision/profile/channel mismatches',async t=>{
  const f=await createPilotFixture(t,{make:false});
  for(const patch of [{status:undefined},{status:'ready'},{actorId:'foreign'},{targetId:'missing'},{bindingRevision:1},{profileRevision:2},{costApprovalId:'other'},{scope:{...f.record.scope,channelId:'group:wrong'}},{secret:'synthetic'}]) {
    const r={...f.record,...patch};if(patch.status===undefined&&Object.hasOwn(patch,'status'))delete r.status;
    assert.throws(()=>f.make({approvedRecords:[r]}));
  }
});
test('existing ownerChatId must match while absence confers no source provenance',async t=>{
  const f=await createPilotFixture(t,{make:false,project:{ownerChatId:'chat'}}),a=f.make(),p=a.capture({approvalId:'approval'});
  assert.equal(a.assertCurrent(p).runtimeSourceProvenance,'unqualified');
  assert.throws(()=>f.make({approvedRecords:[{...f.record,sourceAudience:{externalChatId:'other',chatType:'p2p'},scope:{...f.record.scope,channelId:'private:other'}}]}),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
});
test('custom target must exist and match current selected canonical target/workspace',async t=>{
  const f=await createPilotFixture(t,{make:false});
  const target={id:'worker',workspacePath:f.workspace,worktreeId:'other-worktree',terminalHandle:'other-terminal',harness:'codex'};
  await f.store.transact(s=>{s.projects[0].targets=[target];s.projects[0].chatTargets={chat:'worker'};});
  const r={...f.record,targetId:'worker',scope:{...f.record.scope,agentId:'logical-worker'}},a=f.make({approvedRecords:[r]}),p=a.capture({approvalId:'approval'});
  assert.equal(a.assertCurrent(p).targetId,'worker');
  await f.store.transact(s=>{s.projects[0].chatTargets={chat:'owner'};});assert.throws(()=>a.assertCurrent(p),changed);
});
test('profile/approval revisions are privately captured and never silently updated by copied inputs',async t=>{
  const f=await createPilotFixture(t,{make:false}),r=structuredClone(f.record),p=profileRecord(),profiles=createManagedPilotProfiles({records:[p]}),a=f.make({profiles,approvedRecords:[r]}),proof=a.capture({approvalId:'approval'});
  r.status='revoked';r.approvalRevision=2;p.revision=2;p.accountRef='other';p.costApprovalId='other';
  assert.equal(a.assertCurrent(proof).approvalRevision,1);assert.equal(a.assertCurrent(proof).profile.accountRef,'account-local-ref');
  const replacement=createManagedPilotProfiles({records:[profileRecord({revision:2})]});
  assert.throws(()=>f.make({profiles:replacement}),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
  await a.retire(proof,'profile_changed');assert.throws(()=>a.capture({approvalId:'approval'}),changed);
});
test('retire fences before callback reentry and preregisters callback lifetime with actual Owner',async t=>{
  const f=await createPilotFixture(t,{make:false}),d=deferred();let a,p,seen=false;
  a=f.make({retire(){seen=true;assert.throws(()=>a.assertCurrent(p),changed);assert.throws(()=>a.capture({approvalId:'approval'}),changed);return d.promise;}});p=a.capture({approvalId:'approval'});
  const retiring=a.retire(p,'operator_stop');assert.equal(seen,true);
  const closing=f.owner.close();await flush();let released=false;closing.then(()=>{released=true;});await flush();assert.equal(released,false);
  d.resolve();await retiring;await closing;assert.equal(released,true);
});
test('close fences every approval before callbacks, is reentrant/idempotent and closes all owned entries',async t=>{
  const f=await createPilotFixture(t,{make:false}),r2={...f.record,approvalId:'second',scope:{...f.record.scope,channelId:'private:other'},sourceAudience:{externalChatId:'other',chatType:'p2p'}};let a,p,q,calls=0,join;
  a=f.make({approvedRecords:[f.record,r2],retire(){calls++;assert.throws(()=>a.assertCurrent(p),changed);assert.throws(()=>a.assertCurrent(q),changed);join=a.close();}});
  p=a.capture({approvalId:'approval'});q=a.capture({approvalId:'second'});
  const closing=a.close();assert.equal(closing,join);assert.equal(a.close(),closing);await closing;assert.equal(calls,2);
});
test('Owner qualification callback reentrant close cannot publish a current proof',async t=>{
  const f=await createPilotFixture(t),a=f.producer,p=a.capture({approvalId:'approval'});let arm=true;
  f.setVerify(()=>{if(arm){arm=false;void a.close();}});
  assert.throws(()=>a.assertCurrent(p),changed);await a.close();
});
test('approval data accessors, custom prototypes and forged copies are never evaluated as authority',async t=>{
  const f=await createPilotFixture(t,{make:false});let calls=0;const r=structuredClone(f.record);
  Object.defineProperty(r,'decisionRef',{enumerable:true,get(){calls++;throw Error('synthetic private prose');}});
  assert.throws(()=>f.make({approvedRecords:[r]}),{code:'PILOT_INVALID_APPROVAL'});assert.equal(calls,0);
  const a=f.make(),p=a.capture({approvalId:'approval'});
  assert.throws(()=>a.capture({approvalId:'approval',decisionRef:'copied'}),{code:'PILOT_INVALID_APPROVAL'});
  const otherTracker=createAuthorityTracker(f.store);assert.throws(()=>otherTracker.assertCurrent(p),changed);otherTracker.close();
});

test('even an empty local authority registry rejects an unbranded profile facade',async t=>{
  const f=await createPilotFixture(t,{make:false});
  assert.throws(()=>f.make({approvedRecords:[],profiles:{get(){return profileRecord();}}}),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
});

test('effective binding revision0 never revives original proof after null-to-zero ABA',async t=>{
  const f=await createPilotFixture(t,{project:{bindingRevision:null}}),a=f.producer,p=a.capture({approvalId:'approval'});
  await f.store.transact(s=>{s.projects[0].bindingRevision=0;});await f.store.transact(s=>{s.projects[0].bindingRevision=null;});
  assert.throws(()=>a.assertCurrent(p),changed);assert.throws(()=>a.capture({approvalId:'approval'}),changed);
});

test('a custom alias with the owner tuple preserves existing implicit-owner selection semantics',async t=>{
  const f=await createPilotFixture(t,{make:false}),p=f.store.snapshot().projects[0];
  await f.store.transact(s=>{s.projects[0].targets=[{id:'owner-alias',workspacePath:p.workspacePath,worktreeId:p.worktreeId,terminalHandle:p.terminalHandle,harness:p.harness}];s.projects[0].defaultTarget='owner-alias';});
  const a=f.make(),proof=a.capture({approvalId:'approval'});assert.equal(a.assertCurrent(proof).targetId,'owner');
});

test('approval capacity is finite and duplicate active scopes cannot hide a second association',async t=>{
  const f=await createPilotFixture(t,{make:false});
  const records=Array.from({length:64},(_,i)=>({...f.record,approvalId:`a-${i}`,scope:{...f.record.scope,channelId:`private:chat-${i}`},sourceAudience:{externalChatId:`chat-${i}`,chatType:'p2p'}}));
  const a=f.make({approvedRecords:records});const proof=a.capture({approvalId:'a-63'});assert.equal(a.assertCurrent(proof).approvalId,'a-63');
  assert.throws(()=>f.make({approvedRecords:[...records,{...f.record,approvalId:'over'}]}),{code:'PILOT_INVALID_APPROVAL'});
  assert.throws(()=>f.make({approvedRecords:[f.record,{...f.record,approvalId:'second'}]}),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
});


test('a forged Core Store prototype cannot escape actual Store private-state association checks',async t=>{
  const f=await createPilotFixture(t,{make:false});
  assert.throws(()=>f.make({store:Object.create(Store.prototype)}),{code:'PILOT_ASSOCIATION_UNAVAILABLE'});
});

test('Owner verifier reentry cannot publish a proof during retention registration',async t=>{
  const f=await createPilotFixture(t),a=f.producer;let calls=0,escaped,refusal;
  f.setVerify(()=>{if(++calls===2){try{escaped=a.capture({approvalId:'approval'});}catch(e){refusal=e.code;}}});
  const proof=a.capture({approvalId:'approval'});
  assert.equal(refusal,'AUTHORITY_CHANGED');assert.equal(escaped,undefined);
  assert.equal(a.assertCurrent(proof).scope.agentId,'owner');
});


for(const scenario of ['reject','raw-thenable','mutable-fulfilled','poisoned','all-after-failure']){
  test(`retire ${scenario} is fixed failure without assimilation or false Owner release`,async t=>{
    const childRoot=await mkdtemp(join(tmpdir(),'cingcing-pilot-child-'));
    const child=spawn(process.execPath,[fileURLToPath(new URL('./helpers/managed-pilot-fixture.mjs',import.meta.url)),'retire-probe',scenario],{env:{TMPDIR:childRoot},shell:false,stdio:['ignore','pipe','pipe']});
    const chunks=[],errors=[];let bytes=0,exited=false,pipes=0,over=false,spawnError;
    const timer=setTimeout(()=>{over=true;child.kill('SIGKILL');},5000);
    child.once('error',e=>{spawnError=e;});child.once('exit',()=>{exited=true;});
    for(const [stream,list] of [[child.stdout,chunks],[child.stderr,errors]]){stream.on('data',b=>{bytes+=b.length;if(bytes>16384){over=true;child.kill('SIGKILL');}else list.push(b);});stream.once('close',()=>{pipes++;});}
    const code=await new Promise(resolve=>child.once('close',resolve));clearTimeout(timer);
    // Delete only this parent's known private root, after actual child/stdio close.
    await rm(childRoot,{recursive:true,force:true});
    assert.equal(over,false);assert.equal(spawnError,undefined);assert.equal(exited,true);assert.equal(pipes,2);
    assert.equal(Buffer.concat(errors).toString(),'');
    const r=JSON.parse(Buffer.concat(chunks).toString());
    if(r.base)assert.equal(r.base.startsWith(join(childRoot,'cingcing-pilot-local-')),true);
    if(r.code==='owner_busy')t.diagnostic('initial child owner_busy, no fallback/acquisition retry');
    assert.equal(code,0);assert.equal(r.retireCode,'PILOT_RETIRE_UNCONFIRMED');
    assert.equal(['owner_cleanup_unconfirmed','PILOT_RETIRE_UNCONFIRMED'].includes(r.ownerCode),true);
    assert.equal(r.busy,true);assert.equal(r.thenCalls,0);assert.equal(r.calls,scenario==='all-after-failure'?2:1);
  });
}

test('a real foreign Tracker with initially equal data cannot keep a proof current across this Store authority ABA',async t=>{
  const f=await createPilotFixture(t,{make:false}),other=new Store(join(f.base,'other-state.json'));await other.load();
  await other.transact(s=>{s.projects=f.store.snapshot().projects;});
  const foreignTracker=createAuthorityTracker(other);t.after(()=>foreignTracker.close());
  const a=f.make({tracker:foreignTracker}),proof=a.capture({approvalId:'approval'});
  await f.store.transact(s=>{s.projects[0].tenantId='changed-unlisted-association-field';});
  await f.store.transact(s=>{delete s.projects[0].tenantId;});
  assert.throws(()=>a.assertCurrent(proof),changed);assert.throws(()=>a.capture({approvalId:'approval'}),changed);
});


test('internal association proves exact captured references without callbacks or Store reads',async t=>{
 const f=await createPilotFixture(t),other=new Store(join(f.base,'equal-state.json'));await other.load();await other.transact(s=>{s.projects=f.store.snapshot().projects;});
 const foreign=createAuthorityTracker(other);t.after(()=>foreign.close());let calls=0;
 f.setVerify(()=>{calls++;});const original=f.store.snapshot;f.store.snapshot=()=>{calls++;throw Error('must not read');};
 const input={producer:f.producer,store:f.store,tracker:f.tracker,owner:f.owner,domain:f.domain};
 assert.equal(assertManagedPilotAuthorityAssociation(input),undefined);assert.equal(calls,0);
 for(const patch of [{producer:{...f.producer}},{store:other},{tracker:foreign},{owner:{}},{domain:{}}])assert.throws(()=>assertManagedPilotAuthorityAssociation({...input,...patch}),changed);
 const getter=Object.defineProperty({...input},'store',{enumerable:true,get(){calls++;return f.store;}});assert.throws(()=>assertManagedPilotAuthorityAssociation(getter),changed);assert.equal(calls,0);
 const proxy=new Proxy(input,{get(){calls++;throw Error('trap');},getPrototypeOf(){calls++;throw Error('trap');}});assert.throws(()=>assertManagedPilotAuthorityAssociation(proxy),changed);assert.equal(calls,0);
 f.store.snapshot=original;f.setVerify(()=>{});
 // Association is NOT current authority: it remains an identity statement
 // after retirement, while the existing proof/current check still refuses.
 const proof=f.producer.capture({approvalId:'approval'});await f.producer.retire(proof);
 assert.equal(assertManagedPilotAuthorityAssociation(input),undefined);assert.throws(()=>f.producer.assertCurrent(proof),changed);
});
