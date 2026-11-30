// Private owned fake only. No CLI, account, HTTP, model, DB or filesystem state.
import {readFileSync} from 'node:fs';
import Ajv from 'ajv';
const apply = Reflect.apply, then = Promise.prototype.then;
const frozen = JSON.parse(readFileSync(new URL('./codex-0.167.0-auth-contract.json', import.meta.url), 'utf8'));
const ajv = new Ajv({strict: false, allowUnionTypes: true, validateFormats: false, logger: false});
const validators = Object.fromEntries(Object.entries(frozen.entries).map(([k, e]) => [k, ajv.compile(e.schema)]));
export function assertWire(kind, value) {
  if (!validators[kind](value)) throw Error('fake wire violates frozen A0 contract');
}
export function ownedDeferred({pin = true} = {}) {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  // The fake producer owns rejection BEFORE exposing its source. This is not a
  // production normalizer or a repair for arbitrary poisoned promises.
  if (pin) Object.defineProperty(promise, 'constructor', {value: Object.freeze({[Symbol.species]: Promise})});
  apply(then, promise, [() => {}, () => {}]);
  return {promise, resolve, reject};
}
export function clock() {
  let now = 1000, id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const n = ++id; timers.set(n, {at: now + ms, fn}); return n; },
    clearTimeout(n) { timers.delete(n); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
    rollback(ms) { now -= ms; },
    count: () => timers.size,
  };
}
export const loginId = '11111111-1111-4111-8111-111111111111';
export const login = () => ({type: 'chatgptDeviceCode', loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'SYNTHETIC-ONLY'});
export const account = () => ({requiresOpenaiAuth: true, account: {type: 'chatgpt', email: 'fixture@example.invalid', planType: 'unknown'}});
export const completed = (patch = {}) => ({method: 'account/login/completed', params: {loginId, success: true, error: null, ...patch}});
export async function drain() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
export function fakeOwnedAppServer(settings = {}) {
  const time = clock(), incarnation = Object.freeze({}), listeners = new Set(), calls = [], challenges = [];
  const physical = ownedDeferred();
  let current = incarnation, active = true, exit = false, pipes = false, closes = 0, unsubscribed = false;
  const finish = () => { if (exit && pipes) physical.resolve(); };
  const f = {
    time, calls, challenges, settings,
    requirements: {requirements: {cliAuthCredentialsStore: null, allowedLoginMethods: ['chatgpt']}},
    closeCount: () => closes,
    unsubscribed: () => unsubscribed,
    changeIncarnation() { current = Object.freeze({}); },
    revoke() { active = false; },
    signalExit() { exit = true; finish(); },
    closePipes() { pipes = true; finish(); },
    emit(frame = completed(), source = incarnation) { for (const fn of [...listeners]) fn(frame, source); },
    options() {
      return {
        transport: f.transport, requirements: f.requirements,
        assertEligible(config) { if (!active || config !== 'cli_auth_credentials_store = "ephemeral"\nforced_login_method = "chatgpt"\n') throw Error('private eligibility unavailable'); },
        onChallenge(value) { challenges.push(value); },
        checkAccount(value) { if (value.account?.type !== 'chatgpt' || value.account.email !== 'fixture@example.invalid') throw Error('private account predicate failed'); },
        clock: time, grantDeadline: time.now() + 900000,
      };
    },
  };
  f.transport = {
    incarnation,
    assertCurrent(proof) { if (proof !== current) throw Error('private wrong child'); },
    subscribe(fn) {
      listeners.add(fn); settings.onSubscribe?.(f);
      return () => { listeners.delete(fn); unsubscribed = true; };
    },
    request(method, params) {
      if (listeners.size !== 1 && method === 'account/login/start') throw Error('start before subscription');
      assertWire('clientRequests', {id: 'fixture-request', method, params});
      const source = ownedDeferred(); calls.push({method, params, source});
      settings.onRequest?.(f, method, source);
      if (!settings[`hold:${method}`]) {
        const value = method === 'account/login/start' ? login() : method === 'account/read' ? account() : {status: 'canceled'};
        assertWire(`response:${method}`, value); source.resolve(value);
      }
      return settings.source?.(method, source) ?? source.promise;
    },
    close() {
      closes++;
      if (settings.autoClose !== false) { f.signalExit(); f.closePipes(); }
      return physical.promise;
    },
  };
  return f;
}
