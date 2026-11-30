import test from 'node:test';
import assert from 'node:assert/strict';
import {createManagedPilotProfiles} from '../src/managed-pilot-profile.mjs';
import {profileRecord} from './helpers/managed-pilot-fixture.mjs';
const invalid = {code:'PILOT_INVALID_PROFILE'};
test('profile registry privately copies and deeply freezes nonsecret fixed manifests',()=>{
  const source=profileRecord(), registry=createManagedPilotProfiles({records:[source]}), p=registry.get('profile');
  assert.notEqual(p,source);assert.equal(Object.isFrozen(p),true);assert.equal(Object.isFrozen(p.executableIdentity),true);
  source.modelId='changed';source.executableIdentity.sha256='b'.repeat(64);
  assert.equal(registry.get('profile').modelId,'fixture-model-fixed');assert.equal(p.executableIdentity.sha256,'a'.repeat(64));
  assert.throws(()=>{p.modelId='mutated';},TypeError);assert.throws(()=>registry.get('other'),{code:'PILOT_PROFILE_UNKNOWN'});
});
for(const patch of [{provider:'other'},{providerVersion:'latest'},{revision:0},{revision:1.5},{modelId:'latest'},{modelId:''},{modelId:'x'.repeat(201)},{contract:'x'.repeat(8193)},{contract:'\ud800'},{accountRef:''},{secret:'synthetic-only'},{executableIdentity:{realpath:'relative',sha256:'a'.repeat(64)}},{executableIdentity:{realpath:'/a/../b',sha256:'a'.repeat(64)}},{executableIdentity:{realpath:'/fixed',sha256:'bad'}}]) {
  test(`invalid profile refuses (${Object.keys(patch)[0]} ${JSON.stringify(patch).length})`,()=>assert.throws(()=>createManagedPilotProfiles({records:[profileRecord(patch)]}),invalid));
}
test('profile descriptor schema refuses getter/proxy/custom-array/toJSON without evaluating any',()=>{
  let calls=0;const p=profileRecord();Object.defineProperty(p,'contract',{get(){calls++;throw Error('private getter');},enumerable:true});
  assert.throws(()=>createManagedPilotProfiles({records:[p]}),invalid);
  const proxy=new Proxy(profileRecord(),{ownKeys(){calls++;throw Error('proxy trap');}});
  assert.throws(()=>createManagedPilotProfiles({records:[proxy]}),invalid);
  const array=[profileRecord()];Object.setPrototypeOf(array,{toJSON(){calls++;return [];}});
  assert.throws(()=>createManagedPilotProfiles({records:array}),invalid);assert.equal(calls,0);
});
test('profile exact byte boundary and duplicate/capacity denial preserve immutable identity',()=>{
  const p=profileRecord({contract:'é'.repeat(4096)});assert.equal(createManagedPilotProfiles({records:[p]}).get('profile').contract.length,4096);
  assert.throws(()=>createManagedPilotProfiles({records:[profileRecord({contract:'é'.repeat(4096)+'x'})]}),invalid);
  assert.throws(()=>createManagedPilotProfiles({records:[profileRecord(),profileRecord()]}),invalid);
  const list=Array.from({length:32},(_,i)=>profileRecord({profileId:`p-${i}`}));assert.equal(createManagedPilotProfiles({records:list}).get('p-31').revision,1);
  assert.throws(()=>createManagedPilotProfiles({records:[...list,profileRecord({profileId:'over'})]}),invalid);
});
