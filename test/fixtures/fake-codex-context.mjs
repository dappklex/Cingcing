// A real SDK HTTP client inside the fake child; never a model or provider.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Ajv from "ajv";
const schema = JSON.parse(
  await readFile(
    new URL("codex-0.167.0-mcp-contract.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(schema, "mcp");
const checks = new Map();
export function checkContextSchema(name, value) {
  if (!checks.has(name))
    checks.set(name, ajv.compile({ $ref: `mcp#/definitions/${name}` }));
  if (!checks.get(name)(value))
    throw Error("fake context schema mismatch: " + name);
}
export async function fakeContext(mode) {
  const source = await readFile(
    join(process.env.CODEX_HOME, "config.toml"),
    "utf8",
  );
  const endpoint = JSON.parse(source.match(/^url = (.+)$/m)[1]);
  const tokenVar = JSON.parse(
    source.match(/^bearer_token_env_var = (.+)$/m)[1],
  );
  const client = new Client({ name: "fake-codex", version: "0.167.0" });
  let tools = [],
    connected = false;
  const config = {
    mcp_servers: {
      cingcing_context: {
        url: endpoint,
        bearer_token_env_var: tokenVar,
        enabled_tools: JSON.parse(source.match(/^enabled_tools = (.+)$/m)[1]),
        required: /^required = true$/m.test(source),
        startup_timeout_sec: Number(
          source.match(/^startup_timeout_sec = (.+)$/m)[1],
        ),
      },
    },
    shell_environment_policy: {
      inherit: JSON.parse(source.match(/^inherit = (.+)$/m)[1]),
    },
    projects: {
      [JSON.parse(source.match(/^\[projects\.(.+)\]$/m)[1])]: {
        trust_level: JSON.parse(source.match(/^trust_level = (.+)$/m)[1]),
      },
    },
  };
  if (mode === "context-config-extra")
    config.mcp_servers.foreign = { command: "/fake/never-executed" };
  if (mode === "context-config-redirect")
    config.mcp_servers.cingcing_context.url += "/other";
  if (mode === "context-config-helper")
    config.mcp_servers.cingcing_context.http_headers_helper = "fake-helper";
  if (mode === "context-config-shell")
    config.shell_environment_policy.inherit = "all";
  if (mode === "context-config-trust")
    config.projects[process.cwd()].trust_level = "trusted";
  return {
    source,
    config() {
      return { config, origins: {}, layers: null };
    },
    async start(notify) {
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(endpoint), {
            requestInit: {
              headers: { Authorization: `Bearer ${process.env[tokenVar]}` },
              redirect: "error",
            },
          }),
        );
        tools = (await client.listTools()).tools;
        connected = true;
      } catch {}
      const notice = {
        threadId: "owned-thread",
        name: "cingcing_context",
        status: connected ? "ready" : "failed",
        error: connected ? null : "FAKE_PRIVATE_AUTH",
        failureReason: null,
      };
      if (mode === "context-startup-foreign") notice.threadId = "other-thread";
      if (mode === "context-startup-unknown") notice.status = "futureReady";
      if (mode !== "context-startup-unknown")
        checkContextSchema("McpServerStatusUpdatedNotification", notice);
      notify("mcpServer/startupStatus/updated", notice);
    },
    inventory() {
      const response = {
        data: [
          {
            name: "cingcing_context",
            runtimeStatus: connected ? "connected" : "failed",
            pluginId: null,
            httpOrigin: new URL(endpoint).origin,
            serverInfo: {
              name: "cingcing-context",
              title: null,
              version: "0.1.0",
              description: null,
              icons: null,
              websiteUrl: null,
            },
            serverCapabilities: { tools: {} },
            toolListMeta: null,
            tools: Object.fromEntries(tools.map((t) => [t.name, t])),
            toolsError: connected ? null : "FAKE_PRIVATE_AUTH",
            resources: [],
            resourceTemplates: [],
            authStatus: connected ? "bearerToken" : "notLoggedIn",
          },
        ],
        nextCursor: null,
      };
      const server = response.data[0];
      if (mode === "context-not-connected") server.runtimeStatus = "starting";
      if (mode === "context-state-unknown") server.runtimeStatus = null;
      if (mode === "context-auth-unknown") server.authStatus = "unknown";
      if (mode === "context-tools-error")
        server.toolsError = "FAKE_PRIVATE_TOKEN";
      if (mode === "context-inventory-extra")
        response.data.push({ ...server, name: "foreign" });
      if (mode === "context-origin-foreign")
        server.httpOrigin = "http://127.0.0.1:1";
      if (mode === "context-pagination") response.nextCursor = "more";
      return response;
    },
    async turn({ notify, id }) {
      const item = {
        type: "mcpToolCall",
        id: "context-" + id,
        server: "cingcing_context",
        tool: "conversation_read",
        status: "inProgress",
        arguments: {},
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: true,
        result: null,
        error: null,
        durationMs: null,
      };
      if (mode === "context-message") {
        item.tool = "message_get";
        item.arguments = { messageId: "fake-message" };
      }
      if (mode === "context-tool-unknown") item.tool = "write_scope";
      if (mode === "context-tool-foreign") item.server = "foreign";
      if (mode === "context-tool-scope") item.arguments = { scope: "foreign" };
      notify("item/started", {
        threadId: "owned-thread",
        turnId: id,
        item,
        startedAtMs: 1000,
      });
      const progress = {
        threadId: "owned-thread",
        turnId: id,
        itemId: mode === "context-progress-foreign" ? "foreign-item" : item.id,
        message: "FAKE_PRIVATE_PROGRESS",
      };
      checkContextSchema("McpToolCallProgressNotification", progress);
      notify("item/mcpToolCall/progress", progress);
      if (mode === "context-tool-unfinished") return [item];
      try {
        const result = await client.callTool({
          name: item.tool,
          arguments: item.arguments,
        });
        if (result.isError) throw Error();
        item.status = "completed";
        item.result = {
          content: result.content,
          structuredContent: result.structuredContent ?? null,
          _meta: null,
        };
      } catch {
        item.status = "failed";
        item.error = {
          message: "FAKE_PRIVATE_TOOL_ERROR " + process.env[tokenVar],
        };
      }
      if (mode === "context-tool-uncertain") process.exit(3);
      if (mode === "context-failed-result") item.status = "failed";
      if (mode === "context-tool-status") item.status = "futureCompleted";
      notify("item/completed", {
        threadId: "owned-thread",
        turnId: id,
        item,
        completedAtMs: 2000,
      });
      if (mode === "context-tool-contradiction")
        item.result = { content: [], structuredContent: null, _meta: null };
      return [item];
    },
  };
}
