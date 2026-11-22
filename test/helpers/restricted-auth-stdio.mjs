// Controlled stdio responses shared by the in-process and original-fork fixtures.
import assert from "node:assert/strict";
import { join } from "node:path";
import { completed, login } from "../fixtures/codex-device-auth.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { contextToolDefinitions } from "../../src/context-tools.mjs";

export function fakeRestrictedStdio(probe, { cwd, env }, requests, endpoint, afterChallenge = setImmediate) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let closed = false,
    turns = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0, null);
  };
  child.kill = () => {
    setImmediate(close);
    return true;
  };
  if (probe) {
    setImmediate(() => {
      child.stdout.write(launch.versionLine + "\n");
      close();
    });
    return child;
  }
  const send = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const common = { cwd, model: launch.modelId, modelProvider: "openai" };
  const home = env.CODEX_HOME;
  const receipts = {
    initialize: {
      userAgent: "fake",
      codexHome: home,
      platformFamily: "unix",
      platformOs: "macos",
    },
    "config/read": {
      origins: {},
      config: {
        cli_auth_credentials_store: "ephemeral",
        forced_login_method: "chatgpt",
        model_provider: "openai",
        agents: { enabled: false },
        web_search: "disabled",
        features: Object.fromEntries(
          launch.disabledFeatures.map((key) => [key, false]),
        ),
        sqlite_home: join(home, "sqlite"),
        log_dir: join(home, "logs"),
        mcp_servers: {
          cingcing_context: {
            url: endpoint,
            bearer_token_env_var: "CINGCING_CONTEXT_CAP_TOKEN",
            enabled_tools: ["conversation_read", "message_get"],
          },
        },
        shell_environment_policy: { inherit: "none" },
        projects: { [cwd]: { trust_level: "untrusted" } },
      },
    },
    "configRequirements/read": {
      requirements: {
        cliAuthCredentialsStore: null,
        allowedLoginMethods: ["chatgpt"],
      },
    },
    "account/login/start": login(),
    "account/read": {
      requiresOpenaiAuth: true,
      userId: "synthetic-user",
      account: {
        type: "chatgpt",
        email: "fixture@example.invalid",
        workspaceName: null,
        planType: "pro",
      },
      workspaceRouting: {
        chatgptAccountId: "synthetic-workspace",
        backendOrigin: "https://fixture.invalid",
        accountRoutingOverride: "NO_CONSTRAINT",
      },
    },
    "mcpServerStatus/list": {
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
          tools: Object.fromEntries(
            contextToolDefinitions.map((tool) => [tool.name, tool]),
          ),
        },
      ],
    },
    "thread/start": {
      ...common,
      approvalPolicy: "never",
      sandbox: { type: "readOnly", networkAccess: false },
      thread: {
        ...common,
        id: "thread",
        cliVersion: launch.providerVersion,
        ephemeral: true,
        turns: [],
        forkedFromId: null,
        parentThreadId: null,
      },
    },
  };
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      const { id, method, params } = JSON.parse(chunk);
      requests.push(method);
      setImmediate(() => {
        if (id === undefined || closed) return;
        if (method === "turn/start") {
          const turn = {
            id: `turn-${++turns}`,
            status: "inProgress",
            items: [],
            itemsView: "full",
            error: null,
          };
          send({ id, result: { turn } });
          send({
            method: "turn/started",
            params: { threadId: "thread", turn },
          });
          const item = {
            type: "agentMessage",
            id: `answer-${turn.id}`,
            phase: "final_answer",
            text: "fixture",
          };
          send({
            method: "turn/completed",
            params: {
              threadId: "thread",
              turn: { ...turn, status: "completed", items: [item] },
            },
          });
          return;
        }
        assert.ok(Object.hasOwn(receipts, method), method);
        if (method === "account/login/start")
          assert.deepEqual(params, { type: "chatgptDeviceCode" });
        if (method === "account/read")
          assert.deepEqual(params, { refreshToken: false });
        send({ id, result: receipts[method] });
        if (method === "account/login/start")
          afterChallenge(() => send(completed()));
      });
      done();
    },
  });
  return child;
}
