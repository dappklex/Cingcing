import test from 'node:test';
import assert from 'node:assert/strict';
import {createCodexDeviceAuth, buildCodexDeviceAuthConfig} from '../src/codex-device-auth.mjs';
import {fakeOwnedAppServer, login, loginId, completed, ownedDeferred, drain, assertWire} from './fixtures/codex-device-auth.mjs';
const create = (f, patch = {}) => createCodexDeviceAuth({...f.options(), ...patch});
const fails = (p, code) => assert.rejects(p, e => e.code === code && e.message === 'Codex device auth failed');

test('public device flow subscribes before one start, privately delivers challenge and returns no live capability', async () => {
  const f = fakeOwnedAppServer(), a = create(f), result = a.start();
  assert.equal(a.start(), result);
  await drain();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].params, {type: 'chatgptDeviceCode'});
  assert.deepEqual(f.challenges, [{loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'SYNTHETIC-ONLY'}]);
  f.emit();
  assert.deepEqual(await result, {status: 'auth-flow-completed', configuration: 'configured', productionEligibility: 'unqualified'});
  assert.deepEqual(f.calls.map(x => x.method), ['account/login/start', 'account/read']);
  assert.deepEqual(f.calls[1].params, {refreshToken: false});
  assert.equal(JSON.stringify(a.status()).includes('SYNTHETIC'), false);
  a.close(); await drain();
  assert.equal(a.close().cleanup, 'confirmed');
});

test('missing/unknown/contradictory requirements refuse before any auth-start', () => {
  for (const requirements of [undefined, {}, {requirements: null}, {requirements: {}}, {requirements: {cliAuthCredentialsStore: 'file', allowedLoginMethods: ['chatgpt']}}, {requirements: {cliAuthCredentialsStore: 'unknown', allowedLoginMethods: ['chatgpt']}}, {requirements: {cliAuthCredentialsStore: null, allowedLoginMethods: []}}]) {
    const f = fakeOwnedAppServer();
    assert.throws(() => create(f, {requirements}), {code: 'AUTH_CONFIG_UNAVAILABLE'});
    assert.equal(f.calls.length, 0);
  }
  assert.equal(buildCodexDeviceAuthConfig({requirements: {cliAuthCredentialsStore: 'ephemeral', allowedLoginMethods: ['chatgpt', 'api']}}), 'cli_auth_credentials_store = "ephemeral"\nforced_login_method = "chatgpt"\n');
});

test('a requirements DTO alone never replaces private effective-config eligibility', async () => {
  const f = fakeOwnedAppServer();
  assert.throws(() => create(f, {assertEligible: undefined}), {code: 'AUTH_CONFIG_UNAVAILABLE'});
  const a = create(f, {assertEligible() { throw Error('synthetic private prose'); }});
  await fails(a.start(), 'AUTH_CONFIG_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
});

for (const [name, patch] of [['wrong', {loginId: '22222222-2222-4222-8222-222222222222'}], ['missing', {loginId: undefined}], ['failed', {success: false, error: 'synthetic-secret-prose'}], ['inconsistent', {success: true, error: 'synthetic-secret-prose'}]]) {
  test(`${name} completion cannot become configured`, async () => {
    const f = fakeOwnedAppServer(), a = create(f), result = a.start(); await drain();
    const frame = completed(patch); if (name === 'missing') delete frame.params.loginId;
    f.emit(frame); await fails(result, name === 'wrong' || name === 'missing' ? 'AUTH_CORRELATION_FAILED' : 'AUTH_FAILED');
    assert.equal(f.calls.some(x => x.method === 'account/read'), false);
    assert.equal(JSON.stringify(a.status()).includes('synthetic-secret'), false);
  });
}

test('unsolicited success before start cannot authenticate or issue a start', async () => {
  const f = fakeOwnedAppServer({onSubscribe(f) { f.emit(); }}), a = create(f);
  await fails(a.start(), 'AUTH_CORRELATION_FAILED');
  assert.equal(f.calls.length, 0);
});

test('one early completion during actual start is correlated only after the real start receipt', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/start': true, onRequest(f, method) { if (method === 'account/login/start') f.emit(); }}), a = create(f), result = a.start();
  assert.equal(a.status().pendingRequests, 1);
  f.calls[0].source.resolve(login());
  await result;
  assert.equal(f.calls.filter(x => x.method === 'account/read').length, 1);
  a.close(); await drain();
});

test('foreign transport incarnation fails closed without account read', async () => {
  const f = fakeOwnedAppServer(), a = create(f), result = a.start(); await drain();
  f.emit(completed(), Object.freeze({}));
  await fails(result, 'AUTH_SOURCE_UNSUPPORTED');
  assert.equal(f.calls.some(x => x.method === 'account/read'), false);
});

test('captured child current check detects an incarnation change before challenge publication', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f), result = a.start();
  f.changeIncarnation(); f.calls[0].source.resolve(login());
  await fails(result, 'AUTH_SOURCE_UNSUPPORTED'); assert.equal(f.challenges.length, 0);
});

for (const value of [{...login(), verificationUrl: 'https://evil.invalid/codex/device'}, {...login(), userCode: 'x'.repeat(257)}, {...login(), type: 'chatgpt'}, {...login(), loginId: ''}]) {
  test(`malformed or untrusted source-derived challenge is never published (${Object.keys(value).find(k => value[k] !== login()[k])})`, async () => {
    const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f), result = a.start();
    f.calls[0].source.resolve(value);
    await fails(result, 'AUTH_PROTOCOL_INVALID'); assert.equal(f.challenges.length, 0);
  });
}

test('challenge accessors are rejected without evaluation', async () => {
  let calls = 0;
  const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f), result = a.start(), value = login();
  Object.defineProperty(value, 'userCode', {get() { calls++; throw Error('do not run'); }});
  f.calls[0].source.resolve(value);
  await fails(result, 'AUTH_PROTOCOL_INVALID'); assert.equal(calls, 0);
});

test('cancellation retains a lost start request after physical child close; late success cannot publish', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f), result = a.start();
  a.cancel(); await fails(result, 'AUTH_CANCELLED'); await drain();
  assert.equal(a.status().physicalStopped, true);
  assert.equal(a.close().cleanup, 'unconfirmed'); assert.equal(a.status().pendingRequests, 1);
  f.calls[0].source.resolve(login()); await drain(); f.emit();
  assert.equal(f.challenges.length, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(a.close().cleanup, 'confirmed');
});

test('cancel correlates exactly once and cancel ACK alone does not confirm child exit and pipe closure', async () => {
  const f = fakeOwnedAppServer({autoClose: false}), a = create(f), result = a.start(); await drain();
  a.cancel(); a.cancel(); await fails(result, 'AUTH_CANCELLED'); await drain();
  assert.deepEqual(f.calls.filter(x => x.method === 'account/login/cancel').map(x => x.params), [{loginId}]);
  assert.equal(a.close().cleanup, 'unconfirmed');
  f.signalExit(); await drain(); assert.equal(a.close().cleanup, 'unconfirmed');
  f.closePipes(); await drain(); assert.equal(a.close().cleanup, 'confirmed'); assert.equal(f.closeCount(), 1);
});

test('fixed original five-minute deadline covers pending start and delayed start, never refreshed by progress', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f), result = a.start();
  f.time.advance(299999); assert.equal(a.status().status, 'starting');
  f.time.advance(1); await fails(result, 'AUTH_EXPIRED');
  assert.equal(a.status().pendingRequests, 1);
  f.calls[0].source.resolve(login()); await drain(); assert.equal(f.challenges.length, 0);
  const g = fakeOwnedAppServer(), b = create(g); g.time.advance(300000);
  await fails(b.start(), 'AUTH_EXPIRED'); assert.equal(g.calls.length, 0);
});

test('original shorter grant deadline governs pending auth and completed flow alike', async () => {
  const f = fakeOwnedAppServer(), a = create(f, {grantDeadline: f.time.now() + 20}), result = a.start();
  await drain(); f.time.advance(20); await fails(result, 'GRANT_EXPIRED'); assert.equal(f.closeCount(), 1);
  const g = fakeOwnedAppServer(), b = create(g), done = b.start(); await drain(); g.emit(); await done;
  g.time.advance(900000); assert.equal(b.status().code, 'GRANT_EXPIRED'); assert.equal(g.closeCount(), 1);
});

test('revoke during account read fences both late read and later notifications', async () => {
  const f = fakeOwnedAppServer({'hold:account/read': true}), a = create(f), result = a.start(); await drain(); f.emit(); await drain();
  a.revoke(); await fails(result, 'AUTH_REVOKED');
  assert.equal(a.status().pendingRequests, 1);
  f.calls.find(x => x.method === 'account/read').source.resolve({requiresOpenaiAuth: true, account: {type: 'chatgpt', email: 'fixture@example.invalid', planType: 'unknown'}}); await drain();
  assert.equal(a.status().status, 'revoked');
});

test('account predicate is explicit and reentrant revoke cannot publish configured success', async () => {
  const f = fakeOwnedAppServer(); let a;
  a = create(f, {checkAccount() { a.revoke(); }}); const result = a.start(); await drain(); f.emit();
  await fails(result, 'AUTH_REVOKED');
  const g = fakeOwnedAppServer(), b = create(g, {checkAccount() { return true; }}), r = b.start(); await drain(); g.emit();
  await fails(r, 'AUTH_ACCOUNT_UNQUALIFIED');
});

test('malformed account cannot be repaired by an accepting private predicate', async () => {
  const f = fakeOwnedAppServer({'hold:account/read': true}), a = create(f, {checkAccount() {}}), result = a.start(); await drain(); f.emit(); await drain();
  f.calls.find(x => x.method === 'account/read').source.resolve({requiresOpenaiAuth: false, account: null});
  await fails(result, 'AUTH_ACCOUNT_UNQUALIFIED');
});

test('reentrant close in eligibility/challenge callbacks prevents any later publication or read', async () => {
  const f = fakeOwnedAppServer(); let a;
  a = create(f, {assertEligible() { a.close(); }});
  await fails(a.start(), 'AUTH_FLOW_CLOSED'); assert.equal(f.calls.length, 0);
  const g = fakeOwnedAppServer(); let b;
  b = create(g, {onChallenge() { b.close(); }}); const r = b.start(); await fails(r, 'AUTH_FLOW_CLOSED');
  g.emit(); assert.equal(g.calls.some(x => x.method === 'account/read'), false);
});

for (const [name, source] of [['raw thenable', () => ({then() { throw Error('must not assimilate'); }})], ['raw mutable object', () => ({})], ['rejected native', () => { const d = ownedDeferred(); d.reject(Error('synthetic-secret')); return d.promise; }], ['preowned then poisoned native', () => { const d = ownedDeferred({pin: false}); d.reject(Error('synthetic-secret')); Object.defineProperty(d.promise, 'constructor', {get() { throw Error('private species poison'); }}); return d.promise; }]]) {
  test(`${name} is fixed failure, never success or a fabricated source settlement`, async () => {
    const f = fakeOwnedAppServer({source}), a = create(f), result = a.start();
    await fails(result, name === 'rejected native' ? 'AUTH_REQUEST_FAILED' : 'AUTH_SOURCE_UNSUPPORTED'); await drain();
    assert.equal(f.challenges.length, 0);
    if (name !== 'rejected native') { assert.equal(a.status().pendingRequests, 1); assert.equal(a.close().cleanup, 'unconfirmed'); }
  });
}

test('a shadowed then property on observable native source is never invoked', async () => {
  let invoked = 0;
  const f = fakeOwnedAppServer({source(method, source) { Object.defineProperty(source.promise, 'then', {get() { invoked++; throw Error('do not read'); }}); return source.promise; }}), a = create(f), r = a.start();
  await drain(); f.emit(); await r; assert.equal(invoked, 0); a.close(); await drain();
});

test('raw fulfilled thenable challenge is inspected without assimilation', async () => {
  let calls = 0;
  const source = ownedDeferred();
  const f = fakeOwnedAppServer({source: () => source.promise}), a = create(f), r = a.start();
  // Native resolution itself assimilates thenables; subclass-free producer uses
  // a fulfilled data object whose then becomes callable only AFTER resolution.
  const value = login(); source.resolve(value); value.then = () => { calls++; };
  await fails(r, 'AUTH_PROTOCOL_INVALID'); assert.equal(calls, 0);
});

test('source response loss is unknown and cannot retry; physical close failure stays owned', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/start': true, autoClose: false}), a = create(f), r = a.start();
  f.calls[0].source.reject(Error('synthetic lost receipt'));
  await fails(r, 'AUTH_REQUEST_FAILED'); assert.equal(a.start(), r); assert.equal(f.calls.length, 1);
  assert.equal(a.close().cleanup, 'unconfirmed'); f.signalExit(); f.closePipes(); await drain();
  assert.equal(a.close().cleanup, 'confirmed');
});

test('monotonic rollback fails closed and no new timer extends the original deadline', async () => {
  const f = fakeOwnedAppServer(), a = create(f), r = a.start(); await drain(); f.time.rollback(1);
  assert.equal(a.status().code, 'CLOCK_UNAVAILABLE'); await fails(r, 'CLOCK_UNAVAILABLE'); assert.equal(f.time.count(), 0);
});

test('duplicate terminal success does not start two account reads', async () => {
  const f = fakeOwnedAppServer({'hold:account/read': true}), a = create(f), r = a.start(); await drain(); f.emit(); f.emit(); await drain();
  assert.equal(f.calls.filter(x => x.method === 'account/read').length, 1);
  f.calls.find(x => x.method === 'account/read').source.resolve({requiresOpenaiAuth: true, account: {type: 'chatgpt', email: 'fixture@example.invalid', planType: 'unknown'}});
  await r; a.close(); await drain();
});

test('constructor option accessors are refused without invoking a clock getter', () => {
  const f = fakeOwnedAppServer(), options = f.options(); let calls = 0;
  Object.defineProperty(options, 'clock', {get() { calls++; return f.time; }});
  assert.throws(() => createCodexDeviceAuth(options), {code: 'AUTH_CONFIG_UNAVAILABLE'});
  assert.equal(calls, 0); assert.equal(f.calls.length, 0);
});

test('a proven completed login is not cancelled again during owned close', async () => {
  const f = fakeOwnedAppServer(), a = create(f), r = a.start(); await drain(); f.emit(); await r;
  a.close(); await drain();
  assert.deepEqual(f.calls.map(x => x.method), ['account/login/start', 'account/read']);
});

test('normal initial and post-login account-updated notifications cannot substitute for the correlated completion', async () => {
  const initial = {method: 'account/updated', params: {authMode: null, planType: null}};
  assertWire('serverNotifications', initial);
  const f = fakeOwnedAppServer({onSubscribe(f) { f.emit(initial); }}), a = create(f), r = a.start(); await drain();
  assert.equal(f.calls.length, 1);
  const changed = {method: 'account/updated', params: {authMode: 'chatgpt', planType: 'unknown'}};
  assertWire('serverNotifications', changed);
  f.emit(changed); assert.equal(f.calls.some(x => x.method === 'account/read'), false);
  f.emit(); f.emit(changed);
  assert.equal((await r).status, 'auth-flow-completed');
  f.emit({method: 'account/updated', params: {authMode: 'apikey'}});
  assert.equal(a.status().code, 'AUTH_ACCOUNT_UNQUALIFIED');
  assert.equal(a.status().flowCompleted, true);
});

test('a pending native callback result is rejected while retaining original parent work beyond child exit', async () => {
  const d = ownedDeferred(), f = fakeOwnedAppServer(), a = create(f, {onChallenge() { return d.promise; }}), r = a.start();
  await fails(r, 'AUTH_CALLBACK_FAILED'); await drain();
  assert.equal(a.status().physicalStopped, true); assert.equal(a.status().pendingSources, 1);
  assert.equal(a.close().cleanup, 'unconfirmed'); d.resolve(); await drain(); assert.equal(a.close().cleanup, 'confirmed');
});

test('physical close fulfillment with a truth flag is not an actual void receipt', async () => {
  const d = ownedDeferred(), f = fakeOwnedAppServer(); f.transport.close = () => d.promise;
  const a = create(f), r = a.start(); await drain(); a.cancel(); await fails(r, 'AUTH_CANCELLED');
  d.resolve({stopped: true}); await drain();
  assert.equal(a.status().physicalStopped, false); assert.equal(a.close().cleanup, 'unconfirmed');
});

test('throwing unsubscribe retains its subscription ownership despite known child close', async () => {
  const f = fakeOwnedAppServer(), subscribe = f.transport.subscribe;
  f.transport.subscribe = fn => { subscribe(fn); return () => { throw Error('synthetic unsubscribe failure'); }; };
  const a = create(f), r = a.start(); await drain(); a.cancel(); await fails(r, 'AUTH_CANCELLED'); await drain();
  assert.equal(a.status().physicalStopped, true); assert.equal(a.close().cleanup, 'unconfirmed');
});

test('success-shaped mode-only account data cannot replace an actual ChatGPT account or predicate', async () => {
  const f = fakeOwnedAppServer({'hold:account/read': true}), a = create(f, {checkAccount() {}}), r = a.start(); await drain(); f.emit(); await drain();
  f.calls.find(x => x.method === 'account/read').source.resolve({requiresOpenaiAuth: true});
  await fails(r, 'AUTH_ACCOUNT_UNQUALIFIED');
});

test('one captured child incarnation cannot be enrolled in a second auth attempt', async () => {
  const f = fakeOwnedAppServer(), a = create(f);
  assert.throws(() => create(f), {code: 'AUTH_SOURCE_UNSUPPORTED'});
  const r = a.start(); await drain(); a.cancel(); await fails(r, 'AUTH_CANCELLED');
  assert.throws(() => create(f), {code: 'AUTH_SOURCE_UNSUPPORTED'});
  assert.equal(f.calls.filter(x => x.method === 'account/login/start').length, 1);
});

test('a pending cancel source remains owned independently of confirmed child close', async () => {
  const f = fakeOwnedAppServer({'hold:account/login/cancel': true}), a = create(f), r = a.start(); await drain();
  a.cancel(); await fails(r, 'AUTH_CANCELLED'); await drain();
  assert.equal(a.status().physicalStopped, true); assert.equal(a.status().pendingRequests, 1);
  assert.equal(a.close().cleanup, 'unconfirmed');
  f.calls.find(x => x.method === 'account/login/cancel').source.resolve({status: 'canceled'}); await drain();
  assert.equal(a.close().cleanup, 'confirmed');
});

test('a synchronous request throw after invocation is unknown and never permits replay', async () => {
  const f = fakeOwnedAppServer(); let calls = 0;
  f.transport.request = () => { calls++; throw Error('synthetic potentially after send'); };
  const a = create(f), r = a.start();
  await assert.rejects(r, e => e.code === 'AUTH_REQUEST_FAILED' && e.outcome === 'outcome_unknown');
  assert.equal(a.start(), r); await drain();
  assert.equal(calls, 1); assert.equal(a.close().cleanup, 'unconfirmed'); assert.equal(a.status().pendingRequests, 1);
});

for (const [name, callback] of [['truth flag', () => true], ['fake proof DTO', () => ({auth: 'ready'})], ['native void', () => { const d = ownedDeferred(); d.resolve(); return d.promise; }]]) {
  test(`effective-config guard ${name} cannot authorize start`, async () => {
    const f = fakeOwnedAppServer(), a = create(f, {assertEligible: callback});
    await fails(a.start(), 'AUTH_CONFIG_UNAVAILABLE'); assert.equal(f.calls.length, 0);
  });
}

test('constructor rejects added credential/proof fields and a grant extended beyond fifteen minutes', () => {
  for (const patch of [{auth: 'ready'}, {accountId: 'invented'}, {secret: 'synthetic-not-a-credential'}, {grantDeadline: 1000 + 900001}]) {
    const f = fakeOwnedAppServer(); assert.throws(() => create(f, patch), {code: 'AUTH_CONFIG_UNAVAILABLE'}); assert.equal(f.calls.length, 0);
  }
});

test('eligibility revoked while start is pending never publishes its late challenge even after regrant', async () => {
  let epoch = 1;
  const f = fakeOwnedAppServer({'hold:account/login/start': true}), a = create(f, {assertEligible() { if (epoch !== 1) throw Error('synthetic revoked authority'); }}), r = a.start();
  epoch = 2; f.calls[0].source.resolve(login());
  await fails(r, 'AUTH_CONFIG_UNAVAILABLE'); epoch = 1; f.emit(); await drain();
  assert.equal(f.challenges.length, 0); assert.equal(a.status().flowCompleted, false);
});

test('a synchronous private clock exception cannot escape constructor error sanitization', () => {
  const f = fakeOwnedAppServer();
  assert.throws(() => create(f, {clock: {...f.time, now() { throw Error('synthetic private clock prose'); }}}), e => e.code === 'AUTH_CONFIG_UNAVAILABLE' && e.message === 'Codex device auth failed');
});

test('known synchronous eligibility denial does not invent a permanently pending source', async () => {
  const f = fakeOwnedAppServer(), a = create(f, {assertEligible() { throw Error('synthetic routine authorization denial'); }}), r = a.start();
  await fails(r, 'AUTH_CONFIG_UNAVAILABLE'); await drain();
  assert.equal(a.status().pendingSources, 0);
  assert.equal(a.close().cleanup, 'confirmed');
});

test('a thrown pending native guard source stays owned despite zero auth requests', async () => {
  const d = ownedDeferred(), f = fakeOwnedAppServer(), a = create(f, {assertEligible() { throw d.promise; }}), r = a.start();
  await fails(r, 'AUTH_CONFIG_UNAVAILABLE'); await drain();
  assert.equal(f.calls.length, 0); assert.equal(a.status().pendingSources, 1); assert.equal(a.close().cleanup, 'unconfirmed');
  d.reject(Error('synthetic late guard failure')); await drain(); assert.equal(a.close().cleanup, 'confirmed');
});

// Causal timer faults: distinguish an install that never returned a handle
// from an actually delivered one-shot callback, not elapsed-time cleanup.
function timerFaultClock(f, {installAt, afterInstall = false, clearAt = []} = {}) {
  let installs = 0, clears = 0;
  return {
    port: {
      now: f.time.now,
      setTimeout(fn, ms) {
        installs++;
        if (installs === installAt && !afterInstall) throw Error('synthetic private install error');
        const handle = f.time.setTimeout(fn, ms);
        if (installs === installAt) throw Error('synthetic private install error');
        return handle;
      },
      clearTimeout(handle) {
        clears++;
        if (clearAt.includes(clears)) throw Error('synthetic private clear error');
        f.time.clearTimeout(handle);
      },
    },
    installs: () => installs,
    clears: () => clears,
  };
}

for (const installAt of [1, 2]) for (const afterInstall of [false, true]) {
  test(`timer install ${installAt} failure ${afterInstall ? 'after' : 'before'} scheduling returns fenced control and retains unknown ownership`, async () => {
    const f = fakeOwnedAppServer(), fault = timerFaultClock(f, {installAt, afterInstall}); let a;
    assert.doesNotThrow(() => { a = create(f, {clock: fault.port}); });
    await fails(a.start(), 'CLOCK_UNAVAILABLE'); await drain();
    assert.equal(f.calls.length, 0); assert.equal(f.closeCount(), 1);
    assert.equal(fault.installs(), installAt);
    assert.equal(a.status().physicalStopped, true);
    assert.equal(a.status().pendingTimers, 1);
    assert.equal(a.close().cleanup, 'unconfirmed');
    assert.throws(() => create(f), {code: 'AUTH_SOURCE_UNSUPPORTED'});
    if (afterInstall) {
      f.time.advance(installAt === 1 ? 300000 : 900000); await drain();
      assert.equal(a.status().pendingTimers, 0);
      assert.equal(a.close().cleanup, 'confirmed');
      assert.equal(f.calls.length, 0);
    } else {
      // The exception cannot prove no scheduling effect; no invented receipt.
      f.time.advance(900000); await drain();
      assert.equal(a.status().pendingTimers, 1);
      assert.equal(a.close().cleanup, 'unconfirmed');
    }
  });
}

for (const [action, want] of [['cancel', 'AUTH_CANCELLED'], ['revoke', 'AUTH_REVOKED'], ['close', 'AUTH_FLOW_CLOSED']]) {
  test(`${action} rejects pending start and attempts subscription/physical cleanup even when both timer clears throw`, async () => {
    const f = fakeOwnedAppServer({'hold:account/login/start': true, autoClose: false}), fault = timerFaultClock(f, {clearAt: [1, 2]}), a = create(f, {clock: fault.port}), r = a.start();
    assert.doesNotThrow(() => a[action]());
    await fails(r, want);
    assert.equal(fault.clears(), 2); assert.equal(f.unsubscribed(), true); assert.equal(f.closeCount(), 1);
    assert.equal(a.status().pendingTimers, 2);
    f.signalExit(); await drain(); assert.equal(a.status().physicalStopped, false);
    f.closePipes(); await drain(); assert.equal(a.status().physicalStopped, true);
    assert.equal(a.close().cleanup, 'unconfirmed'); assert.equal(fault.clears(), 2);
    f.calls[0].source.resolve(login()); await drain();
    assert.equal(a.status().pendingRequests, 0); assert.equal(a.close().cleanup, 'unconfirmed');
    f.time.advance(300000); await drain(); assert.equal(a.status().pendingTimers, 1);
    f.time.advance(600000); await drain(); assert.equal(a.status().pendingTimers, 0);
    assert.equal(a.close().cleanup, 'confirmed'); assert.equal(f.calls.length, 1); assert.equal(f.challenges.length, 0);
  });
}

test('one throwing timer clear does not skip clearing the other timer', async () => {
  const f = fakeOwnedAppServer(), fault = timerFaultClock(f, {clearAt: [1]}), a = create(f, {clock: fault.port}), r = a.start(); await drain();
  assert.doesNotThrow(() => a.cancel()); await fails(r, 'AUTH_CANCELLED'); await drain();
  assert.equal(fault.clears(), 2); assert.equal(f.time.count(), 1);
  assert.equal(f.unsubscribed(), true); assert.equal(f.closeCount(), 1);
  assert.equal(a.status().pendingTimers, 1); assert.equal(a.close().cleanup, 'unconfirmed');
  f.time.advance(300000); await drain(); assert.equal(a.close().cleanup, 'confirmed');
});

test('timer clear failure during successful account checks rejects configured publication with a fixed error', async () => {
  const f = fakeOwnedAppServer(), fault = timerFaultClock(f, {clearAt: [1]}), a = create(f, {clock: fault.port}), r = a.start(); await drain(); f.emit();
  await fails(r, 'CLOCK_UNAVAILABLE'); await drain();
  assert.equal(f.unsubscribed(), true); assert.equal(f.closeCount(), 1);
  assert.equal(a.status().flowCompleted, true); assert.equal(a.status().pendingTimers, 1);
  assert.equal(a.close().cleanup, 'unconfirmed');
  f.time.advance(300000); await drain(); assert.equal(a.close().cleanup, 'confirmed');
});

test('thrown native timer source stays owned independently of its late one-shot timer callback', async () => {
  const d = ownedDeferred(), f = fakeOwnedAppServer(); let clears = 0;
  const timer = {
    now: f.time.now,
    setTimeout: f.time.setTimeout,
    clearTimeout(handle) { if (++clears === 1) throw d.promise; f.time.clearTimeout(handle); },
  };
  const a = create(f, {clock: timer}), r = a.start(); await drain();
  assert.doesNotThrow(() => a.cancel()); await fails(r, 'AUTH_CANCELLED'); await drain();
  assert.equal(a.status().pendingSources, 1); assert.equal(a.status().pendingTimers, 1);
  d.reject(Error('synthetic private timer source')); await drain();
  assert.equal(a.status().pendingSources, 0); assert.equal(a.close().cleanup, 'unconfirmed');
  f.time.advance(300000); await drain(); assert.equal(a.close().cleanup, 'confirmed');
});

test('trusted timer clear crossing the original auth deadline cannot publish configured success', async () => {
  const f = fakeOwnedAppServer(); let clears = 0;
  const timer = {
    now: f.time.now,
    setTimeout: f.time.setTimeout,
    clearTimeout(handle) { if (++clears === 1) f.time.advance(300000); f.time.clearTimeout(handle); },
  };
  const a = create(f, {clock: timer}), r = a.start(); await drain(); f.emit();
  await fails(r, 'AUTH_EXPIRED'); await drain();
  assert.equal(a.status().status, 'expired'); assert.equal(a.status().flowCompleted, true);
  assert.equal(a.close().cleanup, 'confirmed'); assert.equal(f.closeCount(), 1);
});
