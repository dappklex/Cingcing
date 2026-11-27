// UNMOUNTED, offline-qualified state machine only. No spawn/IO/auth provider,
// authority minting, token broker, runtime registration or live-ready capability.
// Exact legacy wire and privately selected 0.170 device route.
import {types} from 'node:util';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {pilotShape, pilotId, copyPilotData} from './managed-pilot-profile.mjs';
import {assertCodexWireContract} from './codex-wire-contract.mjs';
import {CODEX_RESTRICTED_170_LAUNCH} from './codex-restricted-app-server-profile.mjs';
const NativePromise = Promise, apply = Reflect.apply, then = Promise.prototype.then;
const species = Object.freeze({[Symbol.species]: NativePromise});
const CONFIG = 'cli_auth_credentials_store = "ephemeral"\nforced_login_method = "chatgpt"\n';
const AUTH_MS = 300000, GRANT_MS = 900000;
// Once per exact private child incarnation, including after local close. This
// prevents module-local replay, not proof of an actual process registry owner.
const claimedIncarnations = new WeakSet();
const error = (code, sent = false) => Object.assign(new Error('Codex device auth failed'), {code, outcome: sent ? 'outcome_unknown' : 'not_submitted'});
const own = (o, k) => {
  const d = o && Object.getOwnPropertyDescriptor(o, k);
  if (!d || !Object.hasOwn(d, 'value')) throw error('AUTH_CONFIG_UNAVAILABLE');
  return d.value;
};
function data(input, maxBytes = 16384) {
  let nodes = 0;
  function copy(v, depth = 0) {
    if (++nodes > 1024 || depth > 12) throw error('AUTH_PROTOCOL_INVALID');
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
    if (typeof v === 'string') {
      if (!v.isWellFormed() || v.includes('\0') || Buffer.byteLength(v) > maxBytes) throw error('AUTH_PROTOCOL_INVALID');
      return v;
    }
    if (!v || typeof v !== 'object' || types.isProxy(v)) throw error('AUTH_PROTOCOL_INVALID');
    const array = Array.isArray(v);
    if (Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype)) throw error('AUTH_PROTOCOL_INVALID');
    const keys = Reflect.ownKeys(v);
    if (keys.length > 512) throw error('AUTH_PROTOCOL_INVALID');
    const out = array ? [] : {};
    let indices = 0;
    for (const key of keys) {
      if (array && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (typeof key !== 'string' || !Object.hasOwn(d, 'value') || !d.enumerable || (array && key !== String(indices++))) throw error('AUTH_PROTOCOL_INVALID');
      Object.defineProperty(out, key, {value: copy(d.value, depth + 1), enumerable: true});
    }
    if (array && indices !== v.length) throw error('AUTH_PROTOCOL_INVALID');
    return Object.freeze(out);
  }
  const result = copy(input);
  // Only the private descriptor-safe copy is serialized, before authority checks.
  if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) throw error('AUTH_PROTOCOL_INVALID');
  return result;
}
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const only = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));
const text = (v, max) => typeof v === 'string' && v.trim() === v && v.length > 0 && Buffer.byteLength(v) <= max && !/[\x00-\x1f\x7f]/.test(v);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);

// Data validation, NOT an eligibility/approval proof. The mandatory separate
// assertEligible private port is still required at every use. Unknown policy
// refuses rather than treating the schema's optional fields as permission.
export function buildCodexDeviceAuthConfig(requirements) {
  try {
    const r = data(requirements).requirements;
    if (!record(r) || !Object.hasOwn(r, 'cliAuthCredentialsStore') || ![null, 'ephemeral'].includes(r.cliAuthCredentialsStore) ||
      !Array.isArray(r.allowedLoginMethods) || !r.allowedLoginMethods.includes('chatgpt') || r.allowedLoginMethods.some(x => !['chatgpt', 'api'].includes(x))) throw 0;
    return CONFIG;
  } catch { throw error('AUTH_CONFIG_UNAVAILABLE'); }
}
const deviceStartFailure = new Map([
  ['device_start_unavailable', 'auth_login_start_device_unavailable'],
  ['device_start_http_403', 'auth_login_start_http_403'],
  ['device_start_http_429', 'auth_login_start_http_429'],
  ['device_start_http_4xx', 'auth_login_start_http_4xx'],
  ['device_start_http_5xx', 'auth_login_start_http_5xx'],
  ['request_timeout', 'auth_login_start_rpc_timeout'],
  ['stream_ended', 'auth_login_start_transport_lost'],
  ['process_exit', 'auth_login_start_transport_lost'],
  ['process_error', 'auth_login_start_transport_lost'],
  ['write_failed', 'auth_login_start_write_unknown'],
  ['partial_frame', 'auth_login_start_reply_invalid'],
  ['invalid_protocol', 'auth_login_start_reply_invalid'],
]);
function deferred() {
  let resolve, reject;
  const promise = new NativePromise((a, b) => { resolve = a; reject = b; });
  Object.defineProperty(promise, 'constructor', {value: species});
  apply(then, promise, [() => {}, () => {}]);
  return {promise, resolve, reject};
}
const plans = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus', 'unknown']);
// v0.170 AccountRateLimitsUpdatedNotification is account-scoped telemetry.
function rateLimits170(params) {
  const exact = (v, keys) => only(v, keys) && keys.every(k => Object.hasOwn(v, k));
  const count = v => Number.isSafeInteger(v) && v >= 0;
  const nullable = (v, matches) => v === null || matches(v);
  const label = v => text(v, 256);
  const window = v => exact(v, ['usedPercent', 'windowDurationMins', 'resetsAt']) &&
    count(v.usedPercent) && v.usedPercent <= 100 &&
    nullable(v.windowDurationMins, count) && nullable(v.resetsAt, count);
  const credits = v => exact(v, ['hasCredits', 'unlimited', 'balance']) &&
    typeof v.hasCredits === 'boolean' && typeof v.unlimited === 'boolean' && nullable(v.balance, label);
  const spend = v => exact(v, ['limit', 'used', 'remainingPercent', 'resetsAt']) &&
    label(v.limit) && label(v.used) && count(v.remainingPercent) && v.remainingPercent <= 100 && count(v.resetsAt);
  if (!exact(params, ['rateLimits'])) return false;
  const v = params.rateLimits;
  return exact(v, ['limitId', 'limitName', 'normalModelSlug', 'primary', 'secondary', 'credits',
    'individualLimit', 'spendControlReached', 'planType', 'rateLimitReachedType']) &&
    [v.limitId, v.limitName, v.normalModelSlug].every(x => nullable(x, label)) &&
    nullable(v.primary, window) && nullable(v.secondary, window) && nullable(v.credits, credits) &&
    nullable(v.individualLimit, spend) && nullable(v.spendControlReached, x => typeof x === 'boolean') &&
    nullable(v.planType, x => plans.has(x)) && nullable(v.rateLimitReachedType, x => [
      'rate_limit_reached', 'workspace_owner_credits_depleted', 'workspace_member_credits_depleted',
      'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached'].includes(x));
}
function accountResult(v) {
  const a = v.account;
  return only(v, ['account', 'requiresOpenaiAuth']) && v.requiresOpenaiAuth === true && only(a, ['type', 'email', 'planType', 'workspaceName']) &&
    a.type === 'chatgpt' && Object.hasOwn(a, 'email') && (a.email === null || text(a.email, 512)) && plans.has(a.planType) &&
    (a.workspaceName === undefined || a.workspaceName === null || text(a.workspaceName, 512));
}
export function snapshotCodex170AccountWitness(input) {
  const code = 'AUTH_CONFIG_UNAVAILABLE';
  const w = copyPilotData(input, code);
  const fields = ['userIdSha256', 'workspaceId', 'backendOrigin'];
  if (!(pilotShape(w, fields) || (pilotShape(w, [...fields, 'planType']) &&
    plans.has(w.planType) && w.planType !== 'unknown')) ||
    typeof w.userIdSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(w.userIdSha256) ||
    !pilotId(w.workspaceId, 512) || !pilotId(w.backendOrigin, 512)) throw error(code);
  try {
    const url = new URL(w.backendOrigin);
    if (url.protocol !== 'https:' || url.origin !== w.backendOrigin) throw 0;
  } catch { throw error(code); }
  return w;
}
function accountFailure170(v, expected) {
  if (!pilotShape(v, ['account', 'requiresOpenaiAuth', 'userId', 'workspaceRouting']) ||
    !pilotShape(v.account, ['type', 'email', 'planType', 'workspaceName']) ||
    !accountResult({account: v.account, requiresOpenaiAuth: v.requiresOpenaiAuth}) ||
    v.account.planType === 'unknown' || !pilotId(v.userId, 512))
    return 'auth_account_metadata_unavailable';
  const route = v.workspaceRouting;
  if (!pilotShape(route, ['chatgptAccountId', 'backendOrigin', 'accountRoutingOverride']) ||
    !pilotId(route.chatgptAccountId, 512) || !pilotId(route.backendOrigin, 512) ||
    !['NO_CONSTRAINT', 'us', 'us_cr'].includes(route.accountRoutingOverride))
    return 'auth_account_metadata_unavailable';
  if (route.chatgptAccountId !== expected.workspaceId || route.backendOrigin !== expected.backendOrigin)
    return 'auth_workspace_witness_mismatch';
  if ((expected.planType !== undefined && v.account.planType !== expected.planType) ||
    createHash('sha256').update(v.userId).digest('hex') !== expected.userIdSha256)
    return 'auth_account_witness_mismatch';
}
// Compare detached observations with the original selection, without granting a lease.
export function assertCodex170AccountObservation(input, witness) {
  if (accountFailure170(copyPilotData(input, 'AUTH_ACCOUNT_UNQUALIFIED'), snapshotCodex170AccountWitness(witness)))
    throw error('AUTH_ACCOUNT_UNQUALIFIED');
}

// Trusted construction only. Transport is a captured per-child port with a
// synchronous incarnation guard. request/close sources MUST already be owned
// and observable native promises. Native brand alone is not that guarantee.
// close fulfills raw void ONLY after actual original child exit+all pipe closes;
// no timeout, signal ACK or cancelled RPC is such a receipt. No real producer is
// supplied here. assertEligible/checkAccount must be synchronous primitive-void
// assertions, not DTOs. Their provenance remains a future assembly gate.
export function createCodexDeviceAuth(options) {
  let transport, incarnation, subscribe, request, physicalClose, current, eligible, onChallenge, checkAccount, clock, nowPort, set, clear, grantDeadline, restrictedClock, expected;
  try {
    if (!options || types.isProxy(options) || Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).some(k =>
      typeof k !== 'string' || !['transport', 'requirements', 'assertEligible', 'onChallenge', 'checkAccount', 'clock', 'grantDeadline', 'wireSelection', 'accountWitness', 'restrictedLaunch'].includes(k) ||
      !Object.hasOwn(Object.getOwnPropertyDescriptor(options, k), 'value'))) throw 0;
    if (Object.hasOwn(options, 'wireSelection')) {
      if (assertCodexWireContract(own(options, 'wireSelection')).providerVersion !== '0.170.0') throw 0;
      expected = snapshotCodex170AccountWitness(own(options, 'accountWitness'));
    } else if (Object.hasOwn(options, 'accountWitness')) throw 0;
    buildCodexDeviceAuthConfig(own(options, 'requirements'));
    transport = own(options, 'transport');
    if (!transport || types.isProxy(transport)) throw 0;
    incarnation = own(transport, 'incarnation');
    [subscribe, request, physicalClose, current] = ['subscribe', 'request', 'close', 'assertCurrent'].map(k => own(transport, k));
    [eligible, onChallenge, checkAccount] = ['assertEligible', 'onChallenge', 'checkAccount'].map(k => own(options, k));
    if (!incarnation || typeof incarnation !== 'object' || [subscribe, request, physicalClose, current, eligible, onChallenge, checkAccount].some(x => typeof x !== 'function')) throw 0;
    clock = Object.hasOwn(options, 'clock') ? own(options, 'clock') : {now: performance.now.bind(performance), setTimeout, clearTimeout};
    if (!clock || types.isProxy(clock)) throw 0;
    [nowPort, set, clear] = ['now', 'setTimeout', 'clearTimeout'].map(k => own(clock, k));
    if ([nowPort, set, clear].some(x => typeof x !== 'function')) throw 0;
    grantDeadline = own(options, 'grantDeadline');
    restrictedClock = Object.hasOwn(options, 'restrictedLaunch');
    if (restrictedClock && (!expected || own(options, 'restrictedLaunch') !== CODEX_RESTRICTED_170_LAUNCH)) throw 0;
  } catch { throw error('AUTH_CONFIG_UNAVAILABLE'); }
  let last;
  try { last = apply(nowPort, clock, []); } catch { throw error('AUTH_CONFIG_UNAVAILABLE'); }
  if (!Number.isFinite(last) || !Number.isFinite(grantDeadline) || grantDeadline < 0 || grantDeadline > last + GRANT_MS) throw error('AUTH_CONFIG_UNAVAILABLE');
  if (claimedIncarnations.has(incarnation)) throw error('AUTH_SOURCE_UNSUPPORTED');
  claimedIncarnations.add(incarnation);
  const authDeadline = restrictedClock ? grantDeadline : last + AUTH_MS, result = deferred(), jobs = new Set();
  let phase = 'idle', diagnostic, code, fenced = false, started = false, sent = false, startSent = false, loginId, early,
    completed = false, published = false, checking = false, terminal, physicalStarted = false, physicalStopped = false,
    subscribed = false, unsubscribe, authTimer, grantTimer, accountTimer, accountDeadline, events = 0;
  // The 0.170 attempt can write one login request, one correlated read and
  // only a pre-read cancellation. No auth RPC survives sealing the attempt.
  let rpcStage = 'unstarted';

  function local() {
    if (fenced) return false;
    let t;
    try { t = apply(nowPort, clock, []); } catch { fail('CLOCK_UNAVAILABLE'); return false; }
    if (!Number.isFinite(t) || t < last) { fail('CLOCK_UNAVAILABLE'); return false; }
    last = t;
    if (t >= grantDeadline) { fail('GRANT_EXPIRED'); return false; }
    if (!published && t >= authDeadline) { fail('AUTH_EXPIRED'); return false; }
    if (accountDeadline !== undefined && t >= accountDeadline) { fail('AUTH_ACCOUNT_UNQUALIFIED', 'auth_account_read_deadline'); return false; }
    return !fenced;
  }
  function observe(original, kind, done, rejected, existing) {
    const job = existing ?? {kind, original};
    job.original = original; jobs.add(job);
    // Do not access then, retry catch, resolve/await-assimilate or mutate a
    // caller promise. Installation failure retains unknown original ownership.
    if (!types.isPromise(original)) return false;
    try {
      apply(then, original, [value => {
        jobs.delete(job);
        try { done(value); } catch { fail('AUTH_PROTOCOL_INVALID'); }
      }, reason => {
        jobs.delete(job);
        try { rejected(reason); } catch { fail('AUTH_REQUEST_FAILED'); }
      }]);
      return true;
    } catch { return false; }
  }
  function unsupported(value) {
    if (value && (typeof value === 'object' || typeof value === 'function')) observe(value, 'source', () => {}, () => {});
  }
  function thrown(value) {
    // A declared synchronous guard throwing an ordinary Error is finished
    // guard work, not an unobservable async source. Thrown promises/opaque
    // sources still retain their distinct original ownership.
    if (!types.isNativeError(value)) unsupported(value);
  }
  function clearTimer(timer) {
    if (!timer || timer.settled) return true;
    if (!timer.installed || timer.clearAttempted) return false;
    // One cleanup attempt only. A throwing/nonvoid clear is not cancellation
    // evidence, even if the clock happened to remove its own timer already.
    timer.clearAttempted = true;
    try {
      const value = apply(clear, clock, [timer.handle]);
      if (value !== undefined) { unsupported(value); return false; }
      if (!timer.running) { timer.settled = true; jobs.delete(timer); }
      return true;
    } catch (e) { thrown(e); return false; }
  }
  function installTimer(deadline, fire) {
    // Register BEFORE the trusted port: it can schedule then throw without
    // handing back a handle. Keep the returned controller to expose that hold.
    const timer = {kind: 'timer', installed: false, clearAttempted: false, running: false, settled: false};
    jobs.add(timer);
    const callback = () => {
      if (timer.settled || timer.running) return;
      timer.running = true;
      try { fire(); }
      catch (e) { thrown(e); fail('CLOCK_UNAVAILABLE'); }
      finally {
        // Only this original one-shot callback actually ending is a receipt;
        // elapsed wall time, another timer or physical child exit is not.
        timer.running = false; timer.settled = true; jobs.delete(timer);
      }
    };
    try {
      const handle = apply(set, clock, [callback, Math.max(0, deadline - last)]);
      if (handle === undefined || types.isPromise(handle)) { unsupported(handle); fail('CLOCK_UNAVAILABLE'); }
      else { timer.handle = handle; timer.installed = true; }
    } catch (e) { thrown(e); fail('CLOCK_UNAVAILABLE'); }
    if (fenced) clearTimer(timer);
    return timer;
  }
  function primitive(port, receiver, args, failureCode) {
    let value;
    try { value = apply(port, receiver, args); }
    catch (e) { thrown(e); fail(failureCode); return false; }
    if (value !== undefined) { unsupported(value); fail(failureCode); return false; }
    // Guards/callbacks can synchronously close/revoke this state machine.
    return local();
  }
  function guard() {
    return local() && primitive(eligible, undefined, [CONFIG], 'AUTH_CONFIG_UNAVAILABLE') &&
      primitive(current, transport, [incarnation], 'AUTH_SOURCE_UNSUPPORTED') && local();
  }
  function releaseSubscription() {
    if (!subscribed || !unsubscribe) return;
    const fn = unsubscribe; unsubscribe = undefined;
    try {
      const value = apply(fn, undefined, []);
      if (value === undefined) subscribed = false;
      else unsupported(value);
    } catch (e) { thrown(e); }
  }
  function stopPhysical() {
    if (physicalStarted) return;
    physicalStarted = true;
    const job = {kind: 'physical'}; jobs.add(job);
    let original;
    try {
      const invalidFrame = restrictedClock && published && code === 'AUTH_PROTOCOL_INVALID';
      original = apply(physicalClose, transport, invalidFrame ? ['invalid_protocol'] : []);
    }
    catch (e) { job.original = e; return; }
    observe(original, 'physical', value => { if (value === undefined) physicalStopped = true; }, () => {}, job);
  }
  function sendCancel() {
    if (!loginId || terminal) return;
    // Cleanup is allowed after local revoke/expiry, but never on a different
    // child incarnation. No later property lookup before captured request.
    let ok;
    try { ok = apply(current, transport, [incarnation]); } catch (e) { thrown(e); return; }
    if (ok !== undefined) { unsupported(ok); return; }
    const id = loginId; loginId = undefined;
    dispatch('account/login/cancel', {loginId: id}, () => {}, true);
  }
  function fence(nextCode, nextPhase) {
    if (fenced) return;
    fenced = true; phase = nextPhase; code = nextCode; early = undefined;
    // Reject before any cleanup port. Each independent attempt must survive
    // another port throwing; the absorbing fence must not hide unfinished work.
    result.reject(error(nextCode, sent));
    for (const step of [() => clearTimer(authTimer), () => clearTimer(grantTimer), () => clearTimer(accountTimer), releaseSubscription, sendCancel, stopPhysical]) {
      try { step(); } catch (e) { thrown(e); }
    }
  }
  function fail(nextCode, detail) {
    if (!fenced && expected) diagnostic = detail;
    const nextPhase = nextCode === 'AUTH_CANCELLED' ? 'cancelled' : nextCode === 'AUTH_REVOKED' ? 'revoked' : nextCode === 'AUTH_FLOW_CLOSED' ? 'closed' : ['AUTH_EXPIRED', 'GRANT_EXPIRED'].includes(nextCode) ? 'expired' : 'failed';
    fence(nextCode, nextPhase);
  }
  function dispatch(method, params, success, cleanup = false) {
    if (!cleanup && !guard()) return;
    if (expected) {
      if (method === 'account/login/start' && rpcStage === 'unstarted') rpcStage = 'login';
      else if (method === 'account/read' && rpcStage === 'login' && terminal) rpcStage = 'checking';
      else if (method === 'account/login/cancel' && cleanup && rpcStage === 'login') rpcStage = 'sealed';
      else { if (!cleanup) fail('AUTH_CORRELATION_FAILED'); return; }
    }
    const rpcFailure = method === 'account/read' ? 'auth_account_read_rpc_failed' : 'auth_login_start_rpc_failed';
    const job = {kind: 'request', method}; jobs.add(job);
    if (method === 'account/login/start') { sent = true; startSent = true; }
    let original;
    try { original = apply(request, transport, [method, Object.freeze(params)]); }
    catch (e) { job.original = e; if (!cleanup) fail('AUTH_REQUEST_FAILED', rpcFailure); return; }
    if (!observe(original, 'request', value => {
      if (cleanup || fenced) return;
      let snapshot;
      try { snapshot = data(value); } catch { fail('AUTH_PROTOCOL_INVALID'); return; }
      if (!guard()) return;
      success(snapshot);
    }, reason => {
      if (cleanup) return;
      const cause = types.isNativeError(reason) && !types.isProxy(reason)
        ? Object.getOwnPropertyDescriptor(reason, 'code')?.value : undefined;
      const startDetail = restrictedClock && method === 'account/login/start' ? deviceStartFailure.get(cause) : undefined;
      const rejection = method === 'account/read' ? 'auth_account_read_rpc_rejected' : 'auth_login_start_rpc_rejected';
      fail('AUTH_REQUEST_FAILED', startDetail ?? (cause === 'request_rejected' ? rejection : rpcFailure));
    }, job) && !cleanup) fail('AUTH_SOURCE_UNSUPPORTED');
  }
  function finishAccount(v) {
    if (expected) {
      rpcStage = 'sealed';
      const issue = accountFailure170(v, expected);
      if (issue) { fail('AUTH_ACCOUNT_UNQUALIFIED', issue); return; }
      if (!clearTimer(accountTimer)) { fail('CLOCK_UNAVAILABLE'); return; }
      if (!guard()) return;
      accountDeadline = undefined;
    } else if (!accountResult(v)) { fail('AUTH_ACCOUNT_UNQUALIFIED'); return; }
    if ((!expected && !primitive(checkAccount, undefined, [v], 'AUTH_ACCOUNT_UNQUALIFIED')) || !guard()) return;
    completed = true; // Preserve the proven checks even if timer cleanup fails.
    if (!clearTimer(authTimer)) { fail('CLOCK_UNAVAILABLE'); return; }
    if (!guard()) return;
    phase = 'completed'; published = true;
    result.resolve(Object.freeze({status: 'auth-flow-completed', configuration: 'configured', productionEligibility: 'unqualified'}));
  }
  function completion(v) {
    if (v.loginId !== loginId) { fail('AUTH_CORRELATION_FAILED'); return; }
    if (!v.success || (v.error !== undefined && v.error !== null)) {
      // These are the pinned native poller's own messages. Never persist provider prose.
      let detail = 'auth_native_completion_failed';
      if (!v.success && v.error === 'device auth timed out after 15 minutes') detail = 'auth_native_poll_timeout';
      else if (!v.success && typeof v.error === 'string') {
        const status = /^device auth failed with status ([45][0-9]{2})(?: [A-Za-z '-]+)?$/.exec(v.error)?.[1];
        if (status?.startsWith('5')) detail = 'auth_native_poll_http_failure';
        else if (status && status !== '403' && status !== '404') detail = 'auth_native_poll_http_rejected';
      }
      fail('AUTH_FAILED', detail);
      return;
    }
    const key = v.loginId;
    if (terminal === key) return;
    terminal = key;
    if (checking) return;
    checking = true; phase = 'checking';
    if (expected) {
      accountDeadline = last + 15000;
      accountTimer = installTimer(accountDeadline, () => fail('AUTH_ACCOUNT_UNQUALIFIED', 'auth_account_read_deadline'));
      if (!guard()) return;
    }
    dispatch('account/read', {refreshToken: false}, finishAccount);
  }
  function receive(frame, source) {
    if (fenced) return;
    if (source !== incarnation) { fail('AUTH_SOURCE_UNSUPPORTED'); return; }
    if (++events > 128) { fail('AUTH_PROTOCOL_INVALID'); return; }
    let v;
    try { v = data(frame, 8192); } catch { fail('AUTH_PROTOCOL_INVALID'); return; }
    if (!guard()) return;
    if (!only(v, ['method', 'params'])) { fail('AUTH_PROTOCOL_INVALID'); return; }
    // A sealed original account may receive bounded quota telemetry during sampling.
    // This observation changes no identity, authority, deadline or receipt.
    if (restrictedClock && published && rpcStage === 'sealed' && v.method === 'account/rateLimits/updated') {
      if (!rateLimits170(v.params)) fail('AUTH_PROTOCOL_INVALID');
      return;
    }
    // Initial/update notifications are real A0 wire, never a login receipt.
    if (v.method === 'account/updated') {
      const p = v.params;
      if (!only(p, ['authMode', 'planType']) || (p.planType !== undefined && p.planType !== null && !plans.has(p.planType))) { fail('AUTH_PROTOCOL_INVALID'); return; }
      if ((p.authMode !== undefined && p.authMode !== null && p.authMode !== 'chatgpt') || (terminal && p.authMode === null)) fail('AUTH_ACCOUNT_UNQUALIFIED');
      return;
    }
    if (v.method !== 'account/login/completed' || !only(v.params, ['loginId', 'success', 'error', 'onboardingEntrypoint'])) { fail('AUTH_PROTOCOL_INVALID'); return; }
    if (!startSent) { fail('AUTH_CORRELATION_FAILED'); return; }
    const p = v.params;
    if (!uuid(p.loginId)) { fail('AUTH_CORRELATION_FAILED'); return; }
    if (typeof p.success !== 'boolean' || (p.error !== undefined && p.error !== null && typeof p.error !== 'string') ||
      (p.onboardingEntrypoint !== undefined && p.onboardingEntrypoint !== null && p.onboardingEntrypoint !== 'life_sciences')) { fail('AUTH_PROTOCOL_INVALID'); return; }
    if (!loginId) {
      if (early) { fail('AUTH_CORRELATION_FAILED'); return; }
      early = p; return;
    }
    completion(p);
  }
  function startResponse(v) {
    if (!only(v, ['type', 'loginId', 'verificationUrl', 'userCode']) || v.type !== 'chatgptDeviceCode' || !uuid(v.loginId) ||
      v.verificationUrl !== 'https://auth.openai.com/codex/device' || !text(v.userCode, 256)) {
      fail('AUTH_PROTOCOL_INVALID', restrictedClock ? 'auth_login_start_challenge_invalid' : undefined);
      return;
    }
    loginId = v.loginId;
    if (early) { const saved = early; early = undefined; completion(saved); return; }
    phase = 'challenge';
    const challenge = Object.freeze({loginId, verificationUrl: v.verificationUrl, userCode: v.userCode});
    if (!primitive(onChallenge, undefined, [challenge], 'AUTH_CALLBACK_FAILED') || !guard()) return;
  }
  function start() {
    if (started || fenced) return result.promise;
    started = true; phase = 'starting';
    if (!guard()) return result.promise;
    subscribed = true;
    let value;
    try { value = apply(subscribe, transport, [receive]); }
    catch (e) { thrown(e); fail('AUTH_SOURCE_UNSUPPORTED'); return result.promise; }
    if (typeof value !== 'function') { unsupported(value); fail('AUTH_SOURCE_UNSUPPORTED'); return result.promise; }
    unsubscribe = value;
    if (fenced) releaseSubscription();
    else dispatch('account/login/start', {type: 'chatgptDeviceCode'}, startResponse);
    return result.promise;
  }
  function status() {
    if (!fenced) local();
    return Object.freeze({status: phase, ...(code ? {code} : {}), ...(diagnostic ? {diagnostic} : {}), flowCompleted: completed, physicalStopped,
      pendingRequests: [...jobs].filter(x => x.kind === 'request').length,
      pendingSources: [...jobs].filter(x => x.kind === 'source').length + Number(subscribed),
      pendingTimers: [...jobs].filter(x => x.kind === 'timer').length,
      cleanup: fenced && physicalStopped && jobs.size === 0 && !subscribed ? 'confirmed' : 'unconfirmed'});
  }
  if (!restrictedClock) authTimer = installTimer(authDeadline, () => { if (!published) fail('AUTH_EXPIRED'); });
  if (!fenced) grantTimer = installTimer(grantDeadline, () => fail('GRANT_EXPIRED'));
  return Object.freeze({start, status, cancel() { fail('AUTH_CANCELLED'); return status(); }, revoke() { fail('AUTH_REVOKED'); return status(); }, close() { fail('AUTH_FLOW_CLOSED'); return status(); }});
}
