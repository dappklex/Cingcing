// Unmounted trusted metadata registry. No executable/config/auth/secret reads.
import {types} from 'node:util';
import {isAbsolute, normalize} from 'node:path';
import {CODEX_170_PATH, CODEX_170_RELEASE} from './codex-170-release.mjs';
import {CODEX_RESTRICTED_170_LAUNCH} from './codex-restricted-app-server-profile.mjs';
const registries = new WeakMap();
const restrictedProfiles = new WeakSet();
const restrictedRegistries = new WeakSet();
export const pilotFailure = code => Object.assign(new Error('Managed pilot unavailable'), {code});
const fail = code => {throw pilotFailure(code);};
export const pilotId = (v, max=512) => typeof v==='string' && v.length>0 && v.trim()===v && v.isWellFormed() && !/[\x00-\x1f\x7f]/.test(v) && Buffer.byteLength(v)<=max;
export const pilotPath = v => pilotId(v,4096) && isAbsolute(v) && normalize(v)===v;
export const pilotRevision = v => Number.isSafeInteger(v) && v>0;
export function pilotShape(v, fields) {
  return v && typeof v==='object' && !types.isProxy(v) && Object.getPrototypeOf(v)===Object.prototype &&
    Reflect.ownKeys(v).length===fields.length && fields.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d && Object.hasOwn(d,'value') && d.enumerable;});
}
// INTERNAL bounded data copy shared with local authority, not an authority mint.
export function copyPilotData(input, code) {
  let nodes=0;
  const copy=(v,depth=0)=>{
    if(++nodes>8192 || depth>12) fail(code);
    if(v===null || typeof v==='boolean' || (typeof v==='number' && Number.isFinite(v))) return v;
    if(typeof v==='string') {if(!v.isWellFormed() || v.includes('\0') || Buffer.byteLength(v)>32768) fail(code);return v;}
    if(!v || typeof v!=='object' || types.isProxy(v)) fail(code);
    const array=Array.isArray(v);
    if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype)) fail(code);
    const keys=Reflect.ownKeys(v);if(keys.length>1024)fail(code);
    const out=array?[]:{};let index=0;
    for(const key of keys){
      if(array && key==='length')continue;
      const d=Object.getOwnPropertyDescriptor(v,key);
      if(typeof key!=='string' || !Object.hasOwn(d,'value') || !d.enumerable || (array && key!==String(index++)))fail(code);
      Object.defineProperty(out,key,{value:copy(d.value,depth+1),enumerable:true});
    }
    if(array && index!==v.length)fail(code);
    return Object.freeze(out);
  };
  const result=copy(input);
  if(Buffer.byteLength(JSON.stringify(result))>524288)fail(code);
  return result;
}
const fields=['profileId','revision','provider','providerVersion','executableIdentity','modelId','contractVersion','contract','accountRef','authMethodId','costApprovalId'];
export function createManagedPilotProfiles(options) {
  return createProfiles(options, '0.167.0');
}
// Separate exact metadata registry for the unmounted same-account mechanism.
export function createManagedCodex170PilotProfiles(options) {
  return createProfiles(options, CODEX_170_RELEASE.providerVersion);
}
export function createManagedCodexRestricted170PilotProfiles(options) {
  return createProfiles(options, CODEX_RESTRICTED_170_LAUNCH.providerVersion, CODEX_RESTRICTED_170_LAUNCH);
}
// Internal profile brand. The attachment and current authority remain required.
export function isManagedCodexRestricted170Registry(registry) {
  return restrictedRegistries.has(registry);
}
export function assertManagedCodexRestricted170Profile(profile) {
  if(!restrictedProfiles.has(profile))fail('PILOT_RESTRICTED_ARTIFACT_UNQUALIFIED');
}
function createProfiles(options, version, restricted) {
  const code=restricted?'PILOT_RESTRICTED_ARTIFACT_UNQUALIFIED':'PILOT_INVALID_PROFILE';
  if(!pilotShape(options,['records']))fail(code);
  const list=copyPilotData(options.records,code);
  if(!Array.isArray(list) || list.length>32)fail(code);
  const records=new Map();
  for(const p of list){
    if(!pilotShape(p,fields) || !pilotId(p.profileId) || records.has(p.profileId) || !pilotRevision(p.revision) || p.provider!=='codex' || p.providerVersion!==version ||
      !pilotShape(p.executableIdentity,['realpath','sha256']) || !pilotPath(p.executableIdentity.realpath) || !/^[0-9a-f]{64}$/.test(p.executableIdentity.sha256) ||
      !pilotId(p.modelId,200) || /(^|[-_:./])latest($|[-_:./])/i.test(p.modelId) || ['auto','default'].includes(p.modelId) ||
      !['contractVersion','accountRef','authMethodId','costApprovalId'].every(k=>pilotId(p[k])) ||
      typeof p.contract!=='string' || !p.contract.trim() || Buffer.byteLength(p.contract)>8192)fail(code);
    if(restricted){
      if(p.modelId!==restricted.modelId || p.authMethodId!==restricted.authMethodId ||
        p.executableIdentity.realpath!==restricted.executableIdentity.realpath ||
        p.executableIdentity.sha256!==restricted.executableIdentity.sha256)fail(code);
      restrictedProfiles.add(p);
    }else if(version===CODEX_170_RELEASE.providerVersion &&
      (p.modelId!==CODEX_170_RELEASE.modelId || p.executableIdentity.realpath!==CODEX_170_PATH ||
        p.executableIdentity.sha256!==CODEX_170_RELEASE.nativeSha256 || p.authMethodId!=='codex-device-code-ephemeral-0.170-v1'))fail(code);
    records.set(p.profileId,p);
  }
  const registry=Object.freeze({get(profileId){return getManagedPilotProfile(registry,profileId);}});
  if(restricted)restrictedRegistries.add(registry);
  registries.set(registry,records);return registry;
}
// INTERNAL registry identity only, including a genuinely empty registry.
export function assertManagedPilotProfileRegistry(registry) {
  if(!registries.has(registry))fail('PILOT_PROFILE_UNAVAILABLE');
}
// INTERNAL genuine-registry association only; no auth/cost/operator approval.
export function getManagedPilotProfile(registry, profileId) {
  const records=registries.get(registry);
  if(!records)fail('PILOT_PROFILE_UNAVAILABLE');
  if(!pilotId(profileId) || !records.has(profileId))fail('PILOT_PROFILE_UNKNOWN');
  return records.get(profileId);
}
