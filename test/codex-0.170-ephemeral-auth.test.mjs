import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createCodexDeviceAuth } from "../src/codex-device-auth.mjs";
import { createManagedCodex170PilotProfiles } from "../src/managed-pilot-profile.mjs";
import { selectCodex170WireContract } from "../src/codex-wire-contract.mjs";
import {
  CODEX_170_PATH,
  CODEX_170_RELEASE,
} from "../src/codex-170-release.mjs";
import { fakeOwnedAppServer, drain } from "./fixtures/codex-device-auth.mjs";

import { CODEX_RESTRICTED_170_LAUNCH } from "../src/codex-restricted-app-server-profile.mjs";

const selection = selectCodex170WireContract(CODEX_170_RELEASE);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const witness = {
  userIdSha256: sha("fixture-user"),
  workspaceId: "fixture-workspace",
  backendOrigin: "https://fixture.invalid",
};
const account = {
  requiresOpenaiAuth: true,
  account: {
    type: "chatgpt",
    email: "fixture@example.invalid",
    planType: "pro",
    workspaceName: null,
  },
  userId: "fixture-user",
  workspaceRouting: {
    chatgptAccountId: witness.workspaceId,
    backendOrigin: witness.backendOrigin,
    accountRoutingOverride: "NO_CONSTRAINT",
  },
};
const accountRun = (f, expected = witness) =>
  createCodexDeviceAuth({
    ...f.options(),
    wireSelection: selection,
    accountWitness: expected,
  });
async function reachRead(f, auth) {
  const pending = auth.start();
  await drain();
  f.emit();
  await drain();
  const request = f.calls.find((r) => r.method === "account/read");
  assert.deepEqual(request.params, { refreshToken: false });
  return { request, pending };
}

test("selected 0.170 correlates one login, verifies original routing and seals the attempt", async () => {
  const f = fakeOwnedAppServer({ "hold:account/read": true });
  const mutable = { ...witness };
  const auth = accountRun(f, mutable);
  mutable.workspaceId = "later-replacement";
  const { request, pending } = await reachRead(f, auth);
  request.source.resolve(account);
  assert.equal((await pending).status, "auth-flow-completed");
  f.emit();
  await drain();
  assert.equal(await auth.start(), await pending);
  auth.close();
  await drain();
  assert.deepEqual(
    f.calls.map((r) => r.method),
    ["account/login/start", "account/read"],
  );
  assert.equal(auth.status().cleanup, "confirmed");
});

test("0.170 refuses mismatched identities, backends and unknown wire fields", async () => {
  const { workspaceName, ...missingName } = account.account;
  assert.equal(workspaceName, null);
  for (const bad of [
    { ...account, userId: "other-user" },
    { ...account, userId: null },
    { ...account, account: missingName },
    { ...account, approved: true },
    { ...account, workspaceRouting: null },
    {
      ...account,
      workspaceRouting: {
        ...account.workspaceRouting,
        chatgptAccountId: "other",
      },
    },
    {
      ...account,
      workspaceRouting: {
        ...account.workspaceRouting,
        backendOrigin: "https://other.invalid",
      },
    },
    {
      ...account,
      workspaceRouting: {
        ...account.workspaceRouting,
        accountRoutingOverride: "other",
      },
    },
    {
      ...account,
      workspaceRouting: { ...account.workspaceRouting, unknown: true },
    },
  ]) {
    const f = fakeOwnedAppServer({ "hold:account/read": true });
    const auth = accountRun(f);
    const { request, pending } = await reachRead(f, auth);
    request.source.resolve(bad);
    await assert.rejects(pending, { code: "AUTH_ACCOUNT_UNQUALIFIED" });
    assert.equal(
      f.calls.some(({ method }) => method === "thread/start"),
      false,
    );
  }
});

test("late 0.170 account verification stays retained after timeout and cannot qualify", async () => {
  const f = fakeOwnedAppServer({ "hold:account/read": true, autoClose: false });
  const auth = accountRun(f);
  const { request, pending } = await reachRead(f, auth);
  f.time.advance(15000);
  await assert.rejects(pending, { code: "AUTH_ACCOUNT_UNQUALIFIED" });
  assert.equal(auth.status().diagnostic, "auth_account_read_deadline");
  f.signalExit();
  await drain();
  assert.equal(auth.status().cleanup, "unconfirmed");
  f.closePipes();
  await drain();
  assert.equal(auth.status().cleanup, "unconfirmed");
  request.source.resolve(account);
  await drain();
  assert.equal(auth.status().cleanup, "confirmed");
  assert.equal(f.calls.length, 2);
});

test("a copied wire descriptor cannot select the 0.170 account shape", () => {
  const f = fakeOwnedAppServer();
  assert.throws(
    () =>
      createCodexDeviceAuth({
        ...f.options(),
        wireSelection: { ...selection },
        accountWitness: witness,
      }),
    { code: "AUTH_CONFIG_UNAVAILABLE" },
  );
  assert.equal(f.calls.length, 0);
});

test("verified login cannot extend the original grant", async () => {
  const f = fakeOwnedAppServer({ "hold:account/read": true });
  const auth = createCodexDeviceAuth({
    ...f.options(),
    wireSelection: selection,
    accountWitness: witness,
    grantDeadline: f.time.now() + 100,
  });
  const { request, pending } = await reachRead(f, auth);
  request.source.resolve(account);
  await pending;
  f.time.advance(100);
  await drain();
  assert.equal(auth.status().code, "GRANT_EXPIRED");
  assert.equal(auth.status().cleanup, "confirmed");
  assert.equal(f.calls.length, 2);
});

test("a distinct profile constructor pins the 0.170 executable, model and method", () => {
  const record = {
    profileId: "private",
    revision: 1,
    provider: "codex",
    providerVersion: CODEX_170_RELEASE.providerVersion,
    executableIdentity: {
      realpath: CODEX_170_PATH,
      sha256: CODEX_170_RELEASE.nativeSha256,
    },
    modelId: CODEX_170_RELEASE.modelId,
    authMethodId: "codex-device-code-ephemeral-0.170-v1",
    contractVersion: "contract",
    contract: "Read only",
    accountRef: "account",
    costApprovalId: "cost",
  };
  assert.deepEqual(
    createManagedCodex170PilotProfiles({ records: [record] }).get("private"),
    record,
  );
  for (const invalid of [
    { ...record, providerVersion: "0.167.0" },
    { ...record, modelId: "gpt-6.1-sol-latest" },
    { ...record, authMethodId: "codex-device-code-ephemeral-v1" },
    {
      ...record,
      executableIdentity: {
        ...record.executableIdentity,
        realpath: "/different/codex",
      },
    },
    {
      ...record,
      executableIdentity: {
        ...record.executableIdentity,
        sha256: "0".repeat(64),
      },
    },
  ])
    assert.throws(
      () => createManagedCodex170PilotProfiles({ records: [invalid] }),
      { code: "PILOT_INVALID_PROFILE" },
    );
});

test("same-account factory refuses a copied registry or unattached original profile without starting", async () => {
  const { createCodex170EphemeralSession } = await import(
    "../src/codex-interactive-auth.mjs"
  );
  const record = {
    profileId: "private",
    revision: 1,
    provider: "codex",
    providerVersion: "0.170.0",
    executableIdentity: {
      realpath: CODEX_170_PATH,
      sha256: CODEX_170_RELEASE.nativeSha256,
    },
    modelId: CODEX_170_RELEASE.modelId,
    authMethodId: "codex-device-code-ephemeral-0.170-v1",
    contractVersion: "contract",
    contract: "Read only",
    accountRef: "account",
    costApprovalId: "cost",
  };
  const profiles = createManagedCodex170PilotProfiles({ records: [record] });
  let invoked = 0;
  const options = {
    profiles,
    profileId: record.profileId,
    workspaceRealpath: "/fixture/workspace",
    relay: {
      assertCurrent() {
        invoked++;
      },
    },
    attachment: {},
    owner: {},
    domain: {},
    processRegistry: {
      track() {
        invoked++;
      },
    },
    startupInputs: {
      sourceCommit: CODEX_170_RELEASE.sourceCommit,
      stableAdministratorInputs: true,
      independentConfigServer: "absent",
    },
    onChallenge() {
      invoked++;
    },
    accountWitness: witness,
    contextMcp: {
      endpoint: "http://127.0.0.1:1234/mcp",
      token: "a".repeat(64),
    },
    grantDeadline: 1000,
  };
  assert.throws(
    () =>
      createCodex170EphemeralSession({ ...options, profiles: { ...profiles } }),
    { code: "PILOT_PROFILE_UNAVAILABLE" },
  );
  assert.throws(() => createCodex170EphemeralSession(options), {
    code: "AUTHORITY_CHANGED",
  });
  assert.throws(
    () => createCodex170EphemeralSession({ ...options, approved: true }),
    { code: "AUTH_CONFIG_UNAVAILABLE" },
  );
  assert.equal(invoked, 0);
});

test("selected managed wire keeps private paths, exact inventory and a two-admission ceiling", async () => {
  const { readFile, stat } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { contextToolDefinitions } = await import("../src/context-tools.mjs");
  const { protocolError } = await import("../src/codex-stdio.mjs");
  const url = new URL("../src/codex-managed.mjs", import.meta.url);
  const source = (await readFile(url, "utf8"))
    .replace(
      /import\s*\{\s*CodexStdio,\s*protocolError,\s*probeCodexVersion,\s*\}\s*from "\.\/codex-stdio\.mjs";/,
      "",
    )
    .replace(
      /import\s*\{\s*claimCodexInteractiveAuth\s*\}\s*from "\.\/codex-interactive-auth\.mjs";/,
      "",
    )
    .replace(
      /from "(\.\/[^"]+)"/g,
      (_, path) => `from ${JSON.stringify(new URL(path, url).href)}`,
    );
  const adapter = await import(
    "data:text/javascript;base64," +
      Buffer.from(
        source +
          `
    let claimCodexInteractiveAuth, CodexStdio, protocolError, probeCodexVersion;
    export function useFixture(ports) {
      ({claimCodexInteractiveAuth, CodexStdio, protocolError, probeCodexVersion} = ports);
    }
  `,
      ).toString("base64")
  );
  const endpoint = "http://127.0.0.1:1234/mcp";
  const events = [];
  let child,
    stop,
    stopped = false,
    turnNumber = 0,
    extraTool = false;
  const joinProcess = new Promise((resolve) => {
    stop = resolve;
  });
  const cap = Object.freeze({});
  const fakeState = {
    ephemeral170: true,
    config: 'cli_auth_credentials_store = "ephemeral"\n',
    guard() {},
    markOpenStage() {},
    assertNewThread(threadId) { assert.equal(threadId, "thread"); },
    async verifyExecutable() {
      events.push("verify");
      return selection;
    },
    bindClose() {},
    async authenticate() {
      events.push("correlated account");
    },
    close() {},
    cleaned() {
      events.push("cleaned");
    },
  };
  class FixtureTransport {
    constructor(options) {
      child = options;
      events.push("spawn");
    }
    notify() {}
    readCapacity() {
      return { remainingBytes: 100 * 1024 * 1024 };
    }
    close() {
      return stopped ? Promise.resolve() : joinProcess;
    }
    async request(method, params) {
      events.push(method);
      const home = child.env.CODEX_HOME;
      if (method === "initialize") {
        assert.equal(params.capabilities.experimentalApi, true);
        return {
          codexHome: home,
          userAgent: "fixture",
          platformFamily: "unix",
          platformOs: "macos",
        };
      }
      if (method === "config/read")
        return {
          config: {
            mcp_servers: {
              cingcing_context: {
                url: endpoint,
                bearer_token_env_var: "CINGCING_CONTEXT_CAP_TOKEN",
                enabled_tools: ["conversation_read", "message_get"],
              },
            },
            shell_environment_policy: { inherit: "none" },
            projects: { [child.cwd]: { trust_level: "untrusted" } },
          },
        };
      if (method === "mcpServerStatus/list") {
        const tools = Object.fromEntries(
          contextToolDefinitions.map((tool) => [tool.name, tool]),
        );
        if (extraTool) tools.extra = {};
        return {
          nextCursor: null,
          data: [
            {
              name: "cingcing_context",
              runtimeStatus: "connected",
              authStatus: "bearerToken",
              httpOrigin: new URL(endpoint).origin,
              pluginId: null,
              toolsError: null,
              serverInfo: { name: "cingcing-context" },
              serverCapabilities: { tools: {} },
              resources: [],
              resourceTemplates: [],
              tools,
            },
          ],
        };
      }
      if (method === "thread/start") {
        assert.equal(params.sandbox, "read-only");
        assert.equal(params.approvalPolicy, "never");
        assert.equal(params.ephemeral, true);
        const same = {
          cwd: child.cwd,
          model: CODEX_170_RELEASE.modelId,
          modelProvider: "openai",
        };
        return {
          ...same,
          approvalPolicy: "never",
          sandbox: { type: "readOnly", networkAccess: false },
          thread: {
            ...same,
            id: "thread",
            cliVersion: "0.170.0",
            forkedFromId: null,
            parentThreadId: null,
            ephemeral: true,
            turns: [],
          },
        };
      }
      assert.equal(method, "turn/start");
      const turn = {
        id: "turn-" + ++turnNumber,
        status: "inProgress",
        items: [],
        itemsView: "full",
        error: null,
      };
      setImmediate(() => {
        child.onNotification({
          method: "turn/started",
          params: { threadId: "thread", turn },
        });
        const item = {
          id: "answer-" + turn.id,
          type: "agentMessage",
          phase: "final_answer",
          text: "fixture",
        };
        child.onNotification({
          method: "turn/completed",
          params: {
            threadId: "thread",
            turn: { ...turn, status: "completed", items: [item] },
          },
        });
      });
      return { turn };
    }
  }
  adapter.useFixture({
    claimCodexInteractiveAuth(proof) {
      assert.equal(proof, cap);
      return fakeState;
    },
    protocolError,
    CodexStdio: FixtureTransport,
    async probeCodexVersion() {
      events.push("version");
      return "codex-cli 0.170.0";
    },
  });
  const options = {
    executable: CODEX_170_PATH,
    cwd: "/fixture/approved-workspace",
    model: CODEX_170_RELEASE.modelId,
    contract: "Read only",
    interactiveAuth: cap,
    contextMcp: { endpoint, token: "a".repeat(64) },
  };
  const session = await adapter.openCodexSession(options);
  const home = child.env.CODEX_HOME;
  assert.equal(child.env.HOME, home);
  assert.equal(child.env.TMPDIR, join(home, "tmp"));
  assert.equal(
    child.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED,
    "1",
  );
  assert.equal(child.cwd, join(home, "cwd"));
  const config = await readFile(join(home, "config.toml"), "utf8");
  for (const dir of ["sqlite", "logs"])
    assert.ok(config.includes(JSON.stringify(join(home, dir))));
  assert.deepEqual(events.slice(0, 4), [
    "verify",
    "version",
    "verify",
    "spawn",
  ]);
  assert.ok(
    events.indexOf("correlated account") < events.indexOf("thread/start"),
  );
  assert.equal(session.capabilities.providerVersion, "0.170.0");
  const input = [{ type: "text", text: "fixture" }];
  for (const turn of [1, 2]) {
    const result = await session.submit(input);
    assert.equal(result.status, "completed");
    assert.equal(result.turnId, "turn-" + turn);
  }
  await assert.rejects(session.submit(input), { code: "session_capacity" });
  assert.equal(turnNumber, 2);
  const closed = session.close();
  await stat(home);
  stopped = true;
  stop();
  await closed;
  await assert.rejects(stat(home), { code: "ENOENT" });
  extraTool = true;
  const threads = events.filter((x) => x === "thread/start").length;
  await assert.rejects(adapter.openCodexSession(options), {
    code: "open_failed",
  });
  assert.equal(events.filter((x) => x === "thread/start").length, threads);
});

async function loadInteractiveToolPolicyFixture() {
  const { readFile } = await import("node:fs/promises");
  const url = new URL("../src/codex-interactive-auth.mjs", import.meta.url);
  const source = (await readFile(url, "utf8"))
    .replace('import { openCodexSession } from "./codex-managed.mjs";', "")
    .replace(
      /from "(\.\/[^"]+)"/g,
      (_, path) => `from ${JSON.stringify(new URL(path, url).href)}`,
    );
  const unit =
    source +
    `
    export {checkPolicy, createInteractiveEngine, disabled170Features};
    export let launches = 0;
    function openCodexSession() {
      launches++;
      return Promise.reject(Object.assign(new Error("synthetic launch"), {
        code: "FIXTURE_LAUNCH_REACHED",
      }));
    }
    //# sourceURL=codex-170-tool-policy-fixture.mjs
  `;
  return import(
    "data:text/javascript;base64," + Buffer.from(unit).toString("base64")
  );
}

test("0.170 exact MCP inventory cannot cover enabled built-in tool defaults", async () => {
  const { checkPolicy, disabled170Features } =
    await loadInteractiveToolPolicyFixture();
  const home = "/fixture/owned";
  const config = {
    cli_auth_credentials_store: "ephemeral",
    forced_login_method: "chatgpt",
    model_provider: "openai",
    features: Object.fromEntries(
      disabled170Features.map((feature) => [feature, false]),
    ),
    agents: { enabled: false },
    tools: {
      experimental_request_user_input: { enabled: false },
      update_plan: { enabled: false },
    },
    web_search: "disabled",
    sqlite_home: home + "/sqlite",
    log_dir: home + "/logs",
  };
  const policy = {
    requirements: {
      allowedLoginMethods: ["chatgpt"],
      cliAuthCredentialsStore: "ephemeral",
    },
  };
  const context = { checkConfig() {} };
  const check = (c) =>
    checkPolicy({ config: c, origins: {} }, policy, context, home);
  assert.deepEqual(check(config), policy);
  for (const feature of [
    "shell_tool",
    "view_image",
    "sleep_tool",
    "unified_exec",
    "multi_agent",
    "multi_agent_v2",
  ]) {
    assert.ok(Object.hasOwn(config.features, feature));
    for (const value of [true, null]) {
      const features = { ...config.features };
      if (value === null) delete features[feature];
      else features[feature] = value;
      assert.throws(() => check({ ...config, features }), {
        code: "AUTH_CONFIG_UNAVAILABLE",
      });
    }
  }
  assert.throws(() => check({ ...config, agents: { enabled: true } }), {
    code: "AUTH_CONFIG_UNAVAILABLE",
  });
});

test("stock 0.170 is fenced before home creation or launch for its final tool surface", async () => {
  const fixture = await loadInteractiveToolPolicyFixture();
  const controller = fixture.createInteractiveEngine({
    values: {
      workspaceRealpath: "/fixture/workspace",
      grantDeadline: 2000,
      processRegistry: {},
      clock: { now: () => 1000, setTimeout: () => 1, clearTimeout() {} },
    },
    profile: {
      executableIdentity: { realpath: CODEX_170_PATH },
      modelId: CODEX_170_RELEASE.modelId,
      contract: "fixture",
    },
    accountWitness: witness,
    contextMcp: {
      endpoint: "http://127.0.0.1:1234/mcp",
      token: "a".repeat(64),
    },
    onChallenge() {
      assert.fail("challenge attempted");
    },
    authorityGuard() {},
    retain() {},
  });
  await assert.rejects(controller.open(), {
    code: "AUTH_TOOLSET_UNQUALIFIED",
    outcome: "not_submitted",
  });
  await controller.close();
  assert.equal(fixture.launches, 0);
});

test("a copied launch descriptor cannot select the restricted grant clock", async () => {
  const {CODEX_RESTRICTED_170_LAUNCH} = await import("../src/codex-restricted-app-server-profile.mjs");
  const f = fakeOwnedAppServer();
  assert.throws(() => createCodexDeviceAuth({...f.options(), wireSelection:selection, accountWitness:witness,
    restrictedLaunch:{...CODEX_RESTRICTED_170_LAUNCH}}), {code:"AUTH_CONFIG_UNAVAILABLE"});
  assert.equal(f.calls.length,0);
});

test("verified restricted login can complete after five minutes and still expires on its original grant", async () => {
  const {CODEX_RESTRICTED_170_LAUNCH} = await import("../src/codex-restricted-app-server-profile.mjs");
  const f = fakeOwnedAppServer({"hold:account/read": true});
  const start = f.time.now();
  const auth = createCodexDeviceAuth({...f.options(), wireSelection: selection,
    accountWitness: witness, restrictedLaunch: CODEX_RESTRICTED_170_LAUNCH, grantDeadline: start + 900000});
  const pending = auth.start();
  await drain();
  f.time.advance(899000);
  f.emit();
  await drain();
  const read = f.calls.find(call => call.method === "account/read");
  assert.ok(read);
  read.source.resolve(account);
  assert.equal((await pending).status,"auth-flow-completed");
  assert.equal(f.calls.filter(call => call.method === "account/login/start").length,1);
  f.time.advance(1000);
  assert.equal(auth.status().code,"GRANT_EXPIRED");
});

test("restricted quota telemetry cannot complete authentication or regrant an expired session", async () => {
  const quota = { method: "account/rateLimits/updated", params: {rateLimits:{
    limitId:"codex",limitName:null,normalModelSlug:null,primary:null,secondary:null,credits:null,
    individualLimit:null,spendControlReached:null,planType:"pro",rateLimitReachedType:null,
  }}};
  for (const stage of ["checking","sealed","expired","malformed"]) {
    const f = fakeOwnedAppServer({"hold:account/read":true});
    const auth = createCodexDeviceAuth({...f.options(), wireSelection:selection, accountWitness:witness,
      restrictedLaunch:CODEX_RESTRICTED_170_LAUNCH, grantDeadline:f.time.now()+100});
    const {request,pending} = await reachRead(f,auth);
    if (stage === "checking") {
      f.emit(quota);
      await assert.rejects(pending, {code:"AUTH_PROTOCOL_INVALID"});
      request.source.resolve(account);
    } else {
      request.source.resolve(account);
      await pending;
      if (stage === "expired") f.time.advance(100);
      f.emit(stage === "malformed" ? {method:quota.method,params:{rateLimits:{planType:"pro"}}} : quota);
      if (stage === "sealed") assert.equal(auth.status().status, "completed");
      else assert.equal(auth.status().code, stage === "expired" ? "GRANT_EXPIRED" : "AUTH_PROTOCOL_INVALID");
    }
    auth.close();
    await drain();
    assert.deepEqual(f.calls.map(c => c.method), ["account/login/start","account/read"]);
  }
});
