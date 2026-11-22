import { matchesPilotChannel } from "./managed-owner-pilot-contract.mjs";
// UNMOUNTED local association/current-original-authority only. No operator,
// Runtime source, endpoint observation, auth or live eligibility is issued.
import {types,isDeepStrictEqual} from 'node:util';
import {realpathSync, statSync} from 'node:fs';
import {Store} from './core.mjs';
import {assertAuthorityTrackerProofCurrent} from './authority-tracker.mjs';
import {assertPluginOwnerDomainActive, retainOwnerForCompletion} from './plugin-owner.mjs';
import {pilotFailure, pilotShape, pilotId, pilotPath, pilotRevision, copyPilotData, getManagedPilotProfile, assertManagedPilotProfileRegistry} from './managed-pilot-profile.mjs';
const apply=Reflect.apply, then=Promise.prototype.then, NativePromise=Promise;
const storeSnapshot=Store.prototype.snapshot, subscribeCommitted=Store.prototype.subscribeCommitted;
const species=Object.freeze({[Symbol.species]:NativePromise}), producers=new WeakMap();
const changed=()=>pilotFailure('AUTHORITY_CHANGED');
const fail=code=>{throw pilotFailure(code);};
const approvalFields=['approvalId','approvalRevision','status','decisionRef','scope','sourceAudience','actorId','endpoint','targetId','bindingRevision','workspaceRealpath','profileId','profileRevision','contractVersion','costApprovalId','maximumExplicitSubmissions'];
function deferred(){
  let resolve,reject;const promise=new NativePromise((a,b)=>{resolve=a;reject=b;});
  Object.defineProperty(promise,'constructor',{value:species});apply(then,promise,[()=>{},()=>{}]);return {promise,resolve,reject};
}
function dataInput(value,fields){const copy=copyPilotData(value,'PILOT_INVALID_APPROVAL');if(!pilotShape(copy,fields))fail('PILOT_INVALID_APPROVAL');return copy;}
function schema(r){
  return pilotShape(r,approvalFields) && ['approvalId','decisionRef','actorId','targetId','profileId','contractVersion','costApprovalId'].every(k=>pilotId(r[k])) &&
    pilotRevision(r.approvalRevision) && pilotRevision(r.profileRevision) && ['approved','disabled','revoked'].includes(r.status) &&
    Number.isSafeInteger(r.bindingRevision) && r.bindingRevision>=0 && r.maximumExplicitSubmissions===2 && pilotPath(r.workspaceRealpath) &&
    pilotShape(r.scope,['projectId','channelId','agentId']) && Object.values(r.scope).every(v=>pilotId(v)) &&
    pilotShape(r.sourceAudience,['externalChatId','chatType']) && pilotId(r.sourceAudience.externalChatId) && ['p2p','group'].includes(r.sourceAudience.chatType) &&
    matchesPilotChannel(r.approvalId,r.scope,r.sourceAudience.chatType,r.sourceAudience.externalChatId) &&
    pilotShape(r.endpoint,['endpointId','appId','brand','ownerId']) && ['endpointId','appId','ownerId'].every(k=>pilotId(r.endpoint[k])) && r.endpoint.brand==='feishu';
}
function currentAssociation(p,r){
  const chat=r.sourceAudience.externalChatId;
  if(p.id!==r.scope.projectId || p.status!=='active' || p.appId!==r.endpoint.appId || p.ownerId!==r.endpoint.ownerId || p.ownerId!==r.actorId ||
    (p.brand===undefined?'feishu':p.brand)!==r.endpoint.brand || (p.bindingRevision??0)!==r.bindingRevision ||
    (r.sourceAudience.chatType==='group' && !p.allowedChatIds?.includes(chat)) ||
    (r.sourceAudience.chatType==='p2p' && p.ownerChatId!==undefined && p.ownerChatId!==chat))throw changed();
  // Existing Runtime selectedTarget/canonicalTargetId semantics, including an
  // implicit owner and a custom alias with the exact owner target tuple.
  const selected=p.chatTargets?.[chat]??p.defaultTarget;
  let target=p,id='owner';
  if(selected && selected!=='owner'){
    const t=p.targets?.find(x=>x.id===selected);if(!t)throw changed();
    if(!['terminalHandle','workspacePath','worktreeId','harness'].every(k=>p[k]===t[k])){target=t;id=selected;}
  }
  if(id!==r.targetId)throw changed();
  try {const path=realpathSync(target.workspacePath);if(path!==r.workspaceRealpath || !statSync(path).isDirectory())throw 0;}
  catch {throw changed();}
}
export function createManagedPilotAuthority(options){
  if(!pilotShape(options,['store','tracker','owner','domain','profiles','approvedRecords','retire']) || typeof options.retire!=='function')fail('PILOT_ASSOCIATION_UNAVAILABLE');
  const {store,tracker,owner,domain,profiles,retire:retirePort}=options;
  if(!(store instanceof Store) || types.isProxy(store) || !tracker || types.isProxy(tracker))fail('PILOT_ASSOCIATION_UNAVAILABLE');
  let captureTracker,readTracker;
  try {apply(storeSnapshot,store,[]);assertManagedPilotProfileRegistry(profiles);captureTracker=Object.getOwnPropertyDescriptor(tracker,'capture').value;readTracker=Object.getOwnPropertyDescriptor(tracker,'assertCurrent').value;
    if(typeof captureTracker!=='function' || typeof readTracker!=='function')throw 0;
    assertPluginOwnerDomainActive({owner,domain});
  }catch {fail('PILOT_ASSOCIATION_UNAVAILABLE');}
  function boundProject(original,record){
    const p=apply(readTracker,tracker,[original]);
    const actual=apply(storeSnapshot,store,[]).projects.find(x=>x.id===record.scope.projectId);
    // Point-in-time source consistency, not a copied projection/second epoch
    // tracker. The real original proof remains mandatory. A foreign Store's
    // initially identical snapshot cannot hide this Store's committed ABA.
    if(!actual || !isDeepStrictEqual(actual,p))throw changed();
    return p;
  }
  const records=copyPilotData(options.approvedRecords,'PILOT_INVALID_APPROVAL');
  if(!Array.isArray(records) || records.length>64)fail('PILOT_INVALID_APPROVAL');
  const entries=new Map(),proofs=new WeakMap(),activeScopes=new Set(),endpoints=new Map();
  for(const r of records){
    if(!schema(r) || entries.has(r.approvalId))fail('PILOT_INVALID_APPROVAL');
    let profile,original;
    try{
      profile=getManagedPilotProfile(profiles,r.profileId);
      if(profile.revision!==r.profileRevision || profile.contractVersion!==r.contractVersion || profile.costApprovalId!==r.costApprovalId)throw 0;
      if(r.status==='approved'){
        const scope=JSON.stringify(r.scope);if(activeScopes.has(scope))throw 0;activeScopes.add(scope);
        original=apply(captureTracker,tracker,[r.scope.projectId]);assertAuthorityTrackerProofCurrent({tracker,proof:original,projectId:r.scope.projectId});
        currentAssociation(boundProject(original,r),r);
      }
      const endpointKey=JSON.stringify([r.scope.projectId,r.endpoint.endpointId]),endpointValue=JSON.stringify(r.endpoint);
      if(endpoints.has(endpointKey)&&endpoints.get(endpointKey)!==endpointValue)throw 0;endpoints.set(endpointKey,endpointValue);
    }catch {fail('PILOT_ASSOCIATION_UNAVAILABLE');}
    entries.set(r.approvalId,{record:r,profile,original,status:r.status,retired:r.status!=='approved',proof:null,registering:false,cleanupStarted:false});
  }
  let closed=false,closing,unsubscribe;
  const projection=e=>Object.freeze({...e.record,status:e.status,profile:e.profile,liveEligibility:'unqualified',operatorProvenance:'unqualified',runtimeSourceProvenance:'unqualified'});
  function notify(e,reason){
    if(!e.proof || e.registering || e.cleanupStarted)return;
    e.cleanupStarted=true;
    let original;
    try{original=apply(retirePort,undefined,[projection(e),reason]);}
    catch(err){
      // A thrown native source is still producer-owned; never assimilate it.
      e.source=err;
      if(types.isPromise(err)){try{apply(then,err,[()=>{},()=>{}]);}catch{}}
      e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));return;
    }
    if(original===undefined){e.finish.resolve();return;}
    e.source=original;
    if(!types.isPromise(original)){e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));return;}
    try{apply(then,original,[value=>{
      if(value===undefined){e.source=undefined;e.finish.resolve();}
      else e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));
    },()=>{e.source=undefined;e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));}]);}
    catch{e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));}
  }
  function mark(e){if(e.status==='approved')e.status='disabled';e.retired=true;}
  function invalidate(e,reason='authority_changed'){mark(e);notify(e,reason);}
  function check(e){
    if(e.checking)throw changed();
    e.checking=true;
    try{
      if(closed || e.retired || e.status!=='approved')throw 0;
      assertAuthorityTrackerProofCurrent({tracker,proof:e.original,projectId:e.record.scope.projectId});
      currentAssociation(boundProject(e.original,e.record),e.record);
      assertPluginOwnerDomainActive({owner,domain});
      if(closed || e.retired || e.status!=='approved')throw 0;
      assertAuthorityTrackerProofCurrent({tracker,proof:e.original,projectId:e.record.scope.projectId});
      currentAssociation(boundProject(e.original,e.record),e.record);
    }catch {invalidate(e);throw changed();}
    finally{e.checking=false;}
  }
  function entryFor(proof){const e=proof&&typeof proof==='object'?proofs.get(proof):undefined;if(!e)throw changed();return e;}
  const producer={
    capture(input){
      const {approvalId}=dataInput(input,['approvalId']);if(!pilotId(approvalId))fail('PILOT_INVALID_APPROVAL');
      const e=entries.get(approvalId);if(!e || e.capturing)throw changed();
      e.capturing=true;
      try{
        check(e);if(e.proof)return e.proof;
        e.proof=Object.freeze({});proofs.set(e.proof,e);e.finish=deferred();e.registering=true;
        try{e.retention=retainOwnerForCompletion(owner,e.finish.promise);}
        catch{mark(e);e.finish.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));throw changed();}
        finally{e.registering=false;}
        if(e.retired)notify(e,'closed');
        check(e);e.projection=projection(e);return e.proof;
      }finally{e.capturing=false;}
    },
    assertCurrent(proof){const e=entryFor(proof);check(e);return e.projection;},
    transition(input){
      const {approvalId,status}=dataInput(input,['approvalId','status']);
      if(!pilotId(approvalId)||!['approved','disabled','revoked'].includes(status))fail('PILOT_INVALID_APPROVAL');
      const e=entries.get(approvalId);if(!e)throw changed();
      if(status==='approved'){if(e.status!=='approved')throw changed();check(e);}
      else{
        if(e.status==='revoked'&&status!=='revoked')throw changed();
        e.status=status;e.retired=true;notify(e,status);
      }
      return Object.freeze({approvalId,status:e.status,liveEligibility:'unqualified'});
    },
    retire(proof,reason='operator_stop'){
      if(!['operator_stop','authority_changed','profile_changed','account_changed','cost_changed','closed'].includes(reason))fail('PILOT_INVALID_APPROVAL');
      const e=entryFor(proof);invalidate(e,reason);return e.finish.promise;
    },
    close(){
      if(closing)return closing.promise;
      closing=deferred();closed=true;
      for(const e of entries.values())mark(e);
      try{unsubscribe();}catch{closing.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'));}
      for(const e of entries.values())notify(e,'closed');
      const pending=[...entries.values()].filter(e=>e.finish);let left=pending.length;
      if(!left)closing.resolve();
      for(const e of pending)apply(then,e.finish.promise,[()=>{if(--left===0)closing.resolve();},()=>closing.reject(pilotFailure('PILOT_RETIRE_UNCONFIRMED'))]);
      return closing.promise;
    },
  };
  const observe=()=>{
    const stale=[];
    for(const e of entries.values())if(!e.retired){try{check(e);}catch{stale.push(e);}}
    // check already fenced each invalid entry before any later capture can use
    // it; callbacks are notifications/cleanup, never a precommit authority ACK.
    for(const e of stale)notify(e,'authority_changed');
  };
  try{unsubscribe=apply(subscribeCommitted,store,[observe]);}catch{fail('PILOT_ASSOCIATION_UNAVAILABLE');}
  Object.freeze(producer);producers.set(producer,{assert:producer.assertCurrent,store,tracker,owner,domain});return producer;
}
// INTERNAL genuine local producer/proof association, never a live I/O permit.
export function assertManagedPilotApprovalCurrent(input){
  if(!pilotShape(input,['producer','proof']))throw changed();
  const p=producers.get(input.producer);if(!p)throw changed();return p.assert(input.proof);
}

// INTERNAL reference association ONLY. No lifetime/current authority, public
// method, Store read, caller getter, callback, I/O or new proof is involved.
export function assertManagedPilotAuthorityAssociation(input){
  if(!pilotShape(input,['producer','store','tracker','owner','domain']))throw changed();
  const record=producers.get(input.producer);
  if(!record || ['store','tracker','owner','domain'].some(k=>record[k]!==input[k]))throw changed();
}
