import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import Ajv from 'ajv';

// Offline characterization only: no CLI/provider imports, spawn, auth or network.
const frozen = JSON.parse(readFileSync(new URL('./fixtures/codex-0.167.0-auth-contract.json', import.meta.url), 'utf8'));
const ajv = new Ajv({strict: false, allowUnionTypes: true, validateFormats: false, logger: false, allErrors: true});
// No coercion/default insertion/property removal. int64 ranges and URL trust are not qualified.
const validators = new Map(Object.entries(frozen.entries).map(([key, entry]) => [key, ajv.compile(entry.schema)]));
const valid = (key, value) => assert.equal(validators.get(key)(value), true, `${key}: ${ajv.errorsText(validators.get(key).errors)}`);
const invalid = (key, value) => assert.equal(validators.get(key)(value), false, key);
const request = (method, params, id = 'fixture-1') => ({id, method, ...(params === undefined ? {} : {params})});
const notification = (method, params) => ({method, params});
const response = (method, value) => valid(`response:${method}`, value);
const client = (method, params, id) => valid('clientRequests', request(method, params, id));
const manifest = frozen.provenance.generatedManifest;

test('exact original package/native and complete generated schema pins are frozen', () => {
  assert.equal(frozen.provenance.packageVersion, '0.167.0');
  assert.equal(frozen.provenance.platformPackageVersion, '0.167.0-darwin-arm64');
  assert.equal(frozen.provenance.originalPins.length, 5);
  assert.equal(frozen.provenance.originalPins.at(-1).sha256, '030316ecfbb41f4e7946e584b0063ef333b7a36cd312ba349f2f6869e39b62cc');
  assert.equal(manifest.length, 322);
  assert.equal(new Set(manifest.map(x => x.path)).size, 322);
  assert.equal(manifest.reduce((sum, x) => sum + x.bytes, 0), 3751081);
  assert.equal(createHash('sha256').update(JSON.stringify(manifest)).digest('hex'), '64aa291dbdecadce87a7e48cdd1cae93802e930dca4916acc11844afab66851c');
  for (const [name, hash] of Object.entries({
    'codex_app_server_protocol.schemas.json': '021462a9bacd117f4cd40c256a4888619d059cec6a65b795198d521ba660e554',
    'codex_app_server_protocol.v2.schemas.json': 'f2576ca5d46be4cfb159906264fbc173efcfcc917ea8fdc38323770e7b657b5a',
  })) assert.equal(manifest.find(x => x.path === name).sha256, hash);
  for (const entry of Object.values(frozen.entries)) {
    const original = manifest.find(x => x.path === entry.source.file);
    assert.equal(entry.source.sha256, original.sha256);
    assert.equal(entry.source.bytes, original.bytes);
  }
});

test('generator receipt proves bounded successful generator exit and both pipe closes only', () => {
  const {generator: g, receipt: r} = frozen.provenance;
  assert.deepEqual(g.argv, ['app-server', 'generate-json-schema', '--out', '<private-schema-dir>']);
  assert.deepEqual(g.environmentKeys, ['HOME', 'CODEX_HOME']);
  assert.equal(g.shell, false);
  assert.equal(r.exited.code, 0);
  assert.equal(r.exited.signal, null);
  assert.equal(r.pipeCloses, 2);
  assert.ok(r.closeMs >= r.exited.atMs && r.closeMs < 10000);
  assert.equal(r.combinedOutputBytes, 0);
  assert.ok(r.generatedBytes <= 33554432);
});

test('selected schemas have complete local transitive references without borrowing unrelated definitions', () => {
  function walk(value, definitions, reachable) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref') {
        assert.match(child, /^#\/definitions\/[^/]+$/);
        const name = child.slice('#/definitions/'.length);
        assert.ok(Object.hasOwn(definitions, name), child);
        if (!reachable.has(name)) { reachable.add(name); walk(definitions[name], definitions, reachable); }
      } else walk(child, definitions, reachable);
    }
  }
  for (const {schema} of Object.values(frozen.entries)) {
    const {definitions = {}, ...root} = schema;
    const reachable = new Set(); walk(root, definitions, reachable);
    assert.deepEqual([...reachable].sort(), Object.keys(definitions).sort());
  }
  assert.equal(Object.hasOwn(frozen.entries['response:account/read'].schema.definitions, 'WorkspaceRouting'), false);
});

test('actual client method discriminators and request IDs are characterized, not a full protocol whitelist', () => {
  assert.equal(frozen.entries.clientRequests.schema.oneOf.length, 10);
  client('initialize', {clientInfo: {name: 'fixture', version: '0'}}, 1);
  client('account/read', {}, '');
  invalid('clientRequests', request('account/read', {}, 1.5));
  invalid('clientRequests', request('account/read', {}, {}));
  invalid('clientRequests', request('account/read', {}, []));
  invalid('clientRequests', request('fixture/not-selected', {}));
  invalid('clientRequests', request('account/read'));
  invalid('clientRequests', request('account/read', {refreshToken: 'true'}));
  client('account/read', {refreshToken: true});
});

test('public login shapes preserve discriminators and mandatory fields', () => {
  for (const params of [{type: 'apiKey', apiKey: 'synthetic-not-a-key'}, {type: 'chatgpt'}, {type: 'chatgptDeviceCode'}]) client('account/login/start', params);
  invalid('clientRequests', request('account/login/start', {type: 'apiKey'}));
  invalid('clientRequests', request('account/login/start', {type: 'apikey', apiKey: 'synthetic'}));
  invalid('clientRequests', request('account/login/start', {type: 'chatgpt', appBrand: 'unknown'}));
  client('account/login/start', {type: 'chatgpt', appBrand: 'codex', useHostedLoginSuccessPage: false});
});

test('internal/experimental shapes remain visible but are not an eligible public token exchange', () => {
  const params = frozen.entries.clientRequests.schema.definitions.LoginAccountParams.oneOf;
  const internal = params.find(x => x.properties.type.enum[0] === 'chatgptAuthTokens');
  assert.match(internal.description, /FOR OPENAI INTERNAL USE ONLY - DO NOT USE/);
  client('account/login/start', {type: 'chatgptAuthTokens', accessToken: 'synthetic', chatgptAccountId: 'fixture'});
  invalid('clientRequests', request('account/login/start', {type: 'chatgptAuthTokens', accessToken: 'synthetic'}));
  for (const branch of params.filter(x => x.properties.type.enum[0].startsWith('amazonBedrock'))) assert.match(branch.description, /experimental/);
  client('account/login/start', {type: 'amazonBedrock', apiKey: 'synthetic', region: 'fixture'});
  client('account/login/start', {type: 'amazonBedrockAccessKeys', accessKeyId: 'synthetic', secretAccessKey: 'synthetic', region: 'fixture'});
});

test('upstream wire permits extra properties and empty key strings, not consumer authority or secret validation', () => {
  const value = request('account/login/start', {type: 'apiKey', apiKey: '', extra: 'not-proof'});
  valid('clientRequests', value);
  assert.equal(value.params.extra, 'not-proof');
  client('account/read', {extra: true});
});

test('login responses require actual branch fields but URL strings are not a trusted login action', () => {
  response('account/login/start', {type: 'apiKey'});
  response('account/login/start', {type: 'chatgpt', authUrl: 'not-a-trusted-url', loginId: 'fixture'});
  response('account/login/start', {type: 'chatgptDeviceCode', verificationUrl: 'not-a-trusted-url', userCode: 'fixture', loginId: 'fixture'});
  invalid('response:account/login/start', {type: 'chatgpt', authUrl: 'fixture'});
  invalid('response:account/login/start', {type: 'chatgptDeviceCode', loginId: 'fixture'});
});

test('account read does not promise a stable account ID or even a populated account', () => {
  for (const account of [undefined, null, {type: 'apiKey'}, {type: 'chatgpt', email: null, planType: 'unknown'}, {type: 'gcp'}]) {
    response('account/read', {requiresOpenaiAuth: true, ...(account === undefined ? {} : {account})});
  }
  invalid('response:account/read', {account: {type: 'apiKey'}});
  invalid('response:account/read', {requiresOpenaiAuth: 'true'});
  invalid('response:account/read', {requiresOpenaiAuth: true, account: {type: 'chatgpt', planType: 'unknown'}});
  const account = frozen.entries['response:account/read'].schema.definitions.Account;
  for (const branch of account.oneOf) assert.equal(Object.hasOwn(branch.properties, 'chatgptAccountId'), false);
});

test('login-completed success without correlation is legal wire, not a ready transition', () => {
  valid('serverNotifications', notification('account/login/completed', {success: true}));
  valid('serverNotifications', notification('account/login/completed', {success: true, loginId: null, error: 'synthetic-error'}));
  invalid('serverNotifications', notification('account/login/completed', {loginId: 'fixture'}));
  invalid('serverNotifications', notification('account/login/completed', {success: 'true'}));
});

test('cancel exact statuses and empty logout are not stop or secure erasure receipts', () => {
  client('account/login/cancel', {loginId: 'fixture'});
  invalid('clientRequests', request('account/login/cancel', {}));
  for (const status of ['canceled', 'notFound']) response('account/login/cancel', {status});
  invalid('response:account/login/cancel', {status: 'cancelled'});
  client('account/logout'); client('account/logout', null);
  response('account/logout', {});
});

test('external-token refresh is a server request with required token/account response, not a client RPC', () => {
  const r = request('account/chatgptAuthTokens/refresh', {reason: 'unauthorized', previousAccountId: null});
  valid('serverRequests', r);
  invalid('clientRequests', r);
  invalid('serverRequests', request('account/chatgptAuthTokens/refresh', {reason: 'expired'}));
  response('account/chatgptAuthTokens/refresh', {accessToken: 'synthetic', chatgptAccountId: 'fixture', chatgptPlanType: null});
  invalid('response:account/chatgptAuthTokens/refresh', {accessToken: 'synthetic'});
});

test('account update optionality and auth mode spelling differ from login variants', () => {
  valid('serverNotifications', notification('account/updated', {}));
  valid('serverNotifications', notification('account/updated', {authMode: 'apikey', planType: null}));
  invalid('serverNotifications', notification('account/updated', {authMode: 'apiKey'}));
  const modes = frozen.entries.serverNotifications.schema.definitions.AuthMode;
  const internal = modes.oneOf.find(x => x.enum?.[0] === 'chatgptAuthTokens');
  assert.match(internal.description, /INTERNAL USE ONLY/);
  assert.match(internal.description, /memory/);
});

test('gateway policy/readiness and provider identity are distinct from generic OpenAI account readiness', () => {
  for (const method of ['account/gatewayOAuth/read', 'account/gatewayOAuth/login', 'account/gatewayOAuth/cancel']) client(method);
  response('account/gatewayOAuth/read', {providerId: 'fixture', providerName: 'fixture', required: true});
  for (const status of [null, 'notReady', 'started', 'succeeded', 'failed']) response('account/gatewayOAuth/read', {providerId: 'fixture', providerName: 'fixture', required: false, status});
  invalid('response:account/gatewayOAuth/read', {providerName: 'fixture', required: true});
  invalid('response:account/gatewayOAuth/read', {providerId: 'fixture', providerName: 'fixture', required: true, status: 'ready'});
  valid('serverNotifications', notification('account/gatewayOAuth/changed', {providerId: 'fixture', status: 'started', authUrl: null}));
  invalid('serverNotifications', notification('account/gatewayOAuth/changed', {status: 'succeeded'}));
  response('account/gatewayOAuth/login', {}); response('account/gatewayOAuth/cancel', {});
});

test('provider auth recovery notification requires correlation but message is arbitrary prose', () => {
  for (const method of ['modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted']) {
    valid('serverNotifications', notification(method, {provider: 'fixture', threadId: 'fixture-thread', turnId: 'fixture-turn', message: 'synthetic-untrusted-prose'}));
    invalid('serverNotifications', notification(method, {provider: 'fixture', threadId: 'fixture-thread', message: 'synthetic'}));
  }
});

test('requirements wire enumerates storage modes, without proving any selected backend behavior', () => {
  client('configRequirements/read');
  response('configRequirements/read', {});
  response('configRequirements/read', {requirements: null});
  for (const mode of ['file', 'keyring', 'auto', 'ephemeral']) response('configRequirements/read', {requirements: {cliAuthCredentialsStore: mode}});
  invalid('response:configRequirements/read', {requirements: {cliAuthCredentialsStore: 'memory'}});
  response('configRequirements/read', {requirements: {allowedLoginMethods: []}});
  response('configRequirements/read', {requirements: {allowedLoginMethods: ['api', 'chatgpt']}});
  invalid('response:configRequirements/read', {requirements: {allowedLoginMethods: ['apiKey']}});
});

test('open-ended config cannot qualify a snake-case credential-store setting or its semantics', () => {
  client('config/read', {includeLayers: true});
  response('config/read', {config: {}, origins: {}});
  invalid('response:config/read', {config: {}});
  response('config/read', {config: {cli_auth_credentials_store: 'not-a-supported-mode'}, origins: {}});
  const config = frozen.entries['response:config/read'].schema.definitions.Config;
  assert.equal(config.additionalProperties, true);
  assert.equal(Object.hasOwn(config.properties, 'cli_auth_credentials_store'), false);
  response('config/read', {config: {forced_login_method: 'api'}, origins: {}});
  invalid('response:config/read', {config: {forced_login_method: 'apiKey'}, origins: {}});
});

test('initialize has gateway-specific opt-in and returns no authenticated-account proof', () => {
  client('initialize', {clientInfo: {name: 'fixture', version: '0'}, capabilities: {explicitGatewayOauth: true}});
  invalid('clientRequests', request('initialize', {clientInfo: {name: 'fixture'}}));
  invalid('clientRequests', request('initialize', {clientInfo: {name: 'fixture', version: '0'}, capabilities: {explicitGatewayOauth: 'true'}}));
  response('initialize', {codexHome: 'synthetic-path', platformFamily: 'fixture', platformOs: 'fixture', userAgent: 'fixture'});
  invalid('response:initialize', {userAgent: 'fixture'});
});

test('generic RPC result is untyped and error prose is not safe application diagnostics', () => {
  valid('rpcResponse', {id: 'fixture', result: {arbitrary: true}});
  invalid('rpcResponse', {id: 'fixture'});
  valid('rpcError', {id: 1, error: {code: -1, message: 'synthetic-untrusted-prose'}});
  invalid('rpcError', {id: 1, error: {code: '1', message: 'synthetic'}});
  invalid('rpcError', {id: 1, error: {code: -1}});
});
