// Internal trusted-controller boundary. No model-facing descriptor or token API.
import { CODEX_RESTRICTED_170_LAUNCH } from "./codex-restricted-app-server-profile.mjs";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { contextToolDefinitions } from "./context-tools.mjs";
import { protocolError } from "./codex-stdio.mjs";
import { MAX_MCP_ITEM_BYTES, serializedBytes } from "./codex-limits.mjs";
const SERVER = "cingcing_context",
  ENV = "CINGCING_CONTEXT_CAP_TOKEN";
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const deny = () => {
  throw protocolError("context_mcp_unavailable", "not_submitted");
};
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const names = ["conversation_read", "message_get"];
function validArgs(name, args) {
  const schema = contextToolDefinitions.find(
    (t) => t.name === name,
  )?.inputSchema;
  if (
    !schema ||
    !object(args) ||
    Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k))
  )
    return false;
  if (schema.required?.some((k) => !Object.hasOwn(args, k))) return false;
  return Object.entries(args).every(([key, value]) => {
    const rule = schema.properties[key];
    if (rule.type === "boolean") return typeof value === "boolean";
    if (rule.type === "integer")
      return (
        Number.isSafeInteger(value) &&
        value >= rule.minimum &&
        value <= rule.maximum
      );
    return (
      typeof value === "string" &&
      !!value.trim() &&
      value.isWellFormed() &&
      !value.includes("\0") &&
      value.length >= rule.minLength &&
      value.length <= rule.maxLength
    );
  });
}
export function contextMcpGuard(descriptor, cwd, restricted) {
  if (
    !object(descriptor) ||
    Object.keys(descriptor).sort().join(",") !== "endpoint,token" ||
    typeof descriptor.endpoint !== "string" ||
    typeof descriptor.token !== "string"
  )
    deny();
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(
    descriptor.endpoint,
  );
  if (
    !match ||
    Number(match[1]) > 65535 ||
    !/^[a-f0-9]{64}$/.test(descriptor.token)
  )
    deny();
  const endpoint = descriptor.endpoint,
    origin = new URL(endpoint).origin;
  return {
    env: { [ENV]: descriptor.token },
    config: `[mcp_servers.${SERVER}]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "${ENV}"\nenabled_tools = ["conversation_read", "message_get"]\nrequired = true\nstartup_timeout_sec = 5\n[shell_environment_policy]\ninherit = "none"\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "untrusted"\n`,
    checkConfig(response) {
      const config = response?.config,
        servers = config?.mcp_servers,
        server = servers?.[SERVER];
      if (
        !object(servers) ||
        Object.keys(servers).join(",") !== SERVER ||
        !object(server) ||
        server.url !== endpoint ||
        server.bearer_token_env_var !== ENV ||
        !isDeepStrictEqual(server.enabled_tools, names) ||
        config.shell_environment_policy?.inherit !== "none" ||
        config.projects?.[cwd]?.trust_level !== "untrusted"
      )
        deny();
      const allowed = [
        "url",
        "bearer_token_env_var",
        "enabled_tools",
        "required",
        "startup_timeout_sec",
        "enabled",
        "tool_timeout_sec",
        "disabled_tools",
      ];
      if (restricted === CODEX_RESTRICTED_170_LAUNCH && server.environment_id === "local")
        allowed.push("environment_id");
      if (
        Object.keys(server).some((k) => !allowed.includes(k)) ||
        server.enabled === false ||
        (server.disabled_tools != null &&
          (!Array.isArray(server.disabled_tools) ||
            server.disabled_tools.length))
      )
        deny();
    },
    checkInventory(response, phase) {
      if (
        response?.nextCursor !== null ||
        !Array.isArray(response.data) ||
        response.data.length !== 1
      )
        deny();
      const server = response.data[0];
      // 0.170 reports null for discovery without a thread. The second call
      // names the new thread and must prove its connected runtime.
      if (
        server.name !== SERVER ||
        (server.runtimeStatus !== "connected" &&
          !(restricted === CODEX_RESTRICTED_170_LAUNCH &&
            phase === "before-thread" &&
            server.runtimeStatus === null)) ||
        server.authStatus !== "bearerToken" ||
        server.httpOrigin !== origin ||
        server.pluginId !== null ||
        server.toolsError !== null ||
        server.serverInfo?.name !== "cingcing-context" ||
        !object(server.serverCapabilities?.tools) ||
        Object.keys(server.serverCapabilities).some((k) => k !== "tools") ||
        !Array.isArray(server.resources) ||
        server.resources.length ||
        !Array.isArray(server.resourceTemplates) ||
        server.resourceTemplates.length ||
        !object(server.tools) ||
        !isDeepStrictEqual(Object.keys(server.tools).sort(), [...names].sort())
      )
        deny();
      for (const expected of contextToolDefinitions) {
        const actual = server.tools[expected.name];
        if (
          actual?.name !== expected.name ||
          !isDeepStrictEqual(actual.inputSchema, expected.inputSchema) ||
          !isDeepStrictEqual(actual.annotations, expected.annotations)
        )
          deny();
      }
    },
    startup(params, threadId) {
      if (
        !object(params) ||
        params.name !== SERVER ||
        !["starting", "ready"].includes(params.status) ||
        params.error !== null ||
        params.failureReason !== null ||
        (params.threadId !== null &&
          (typeof params.threadId !== "string" ||
            (threadId && params.threadId !== threadId)))
      )
        deny();
      return params.threadId;
    },
    call(item) {
      if (serializedBytes(item) > MAX_MCP_ITEM_BYTES)
        throw protocolError("mcp_item_capacity_exceeded");
      if (
        !object(item) ||
        item.type !== "mcpToolCall" ||
        item.server !== SERVER ||
        !names.includes(item.tool) ||
        !validArgs(item.tool, item.arguments) ||
        item.readOnlyHint !== true ||
        item.pluginId !== null ||
        item.appContext !== null ||
        item.mcpAppUi !== null ||
        !["inProgress", "completed", "failed"].includes(item.status)
      )
        deny();
      if (
        item.status === "inProgress" &&
        (item.result !== null || item.error !== null)
      )
        deny();
      if (
        item.status === "completed" &&
        (!object(item.result) ||
          !Array.isArray(item.result.content) ||
          item.error !== null)
      )
        deny();
      if (
        item.status === "failed" &&
        ((item.error !== null &&
          (!object(item.error) || typeof item.error.message !== "string")) ||
          (item.result !== null &&
            (!object(item.result) || !Array.isArray(item.result.content))))
      )
        deny();
      return {
        itemId: item.id,
        tool: item.tool,
        status: item.status,
        identity: digest([item.server, item.tool, item.arguments]),
        outcome: digest([item.status, item.result, item.error]),
      };
    },
  };
}
