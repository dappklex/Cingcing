import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  InitializeRequestSchema,
  CallToolRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { createContextMcp } from "./context-tools.mjs";

// Stateless SDK Streamable HTTP, one Server/transport per bounded POST. The
// controller supplies authorize(); no request argument or MCP session owns scope.
const MAX_RESPONSE = 1048576;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v, keys) =>
  object(v) && Object.keys(v).every((k) => keys.includes(k));
const error = (status, message) =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message },
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
function boundedId(value) {
  return (
    Number.isSafeInteger(value) ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= 128 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      value.isWellFormed())
  );
}
function valid(input) {
  if (
    !only(input, ["jsonrpc", "id", "method", "params"]) ||
    input.jsonrpc !== "2.0"
  )
    return false;
  const params = input.params ?? {};
  if (input.method === "notifications/initialized")
    return input.id === undefined && only(params, []);
  if (!boundedId(input.id)) return false;
  switch (input.method) {
    case "initialize":
      return (
        only(params, [
          "protocolVersion",
          "capabilities",
          "clientInfo",
          "_meta",
        ]) && InitializeRequestSchema.safeParse(input).success
      );
    case "ping":
      return only(params, []);
    // The native inventory also probes the two listing methods. The SDK has
    // no resource handlers and returns JSON-RPC Method Not Found for both.
    case "resources/list":
    case "resources/templates/list":
    case "tools/list":
      return (
        only(params, ["_meta"]) &&
        (!Object.hasOwn(params, "_meta") ||
          (only(params._meta, ["progressToken"]) &&
            boundedId(params._meta.progressToken)))
      );
    case "tools/call":
      return (
        only(params, ["name", "arguments", "_meta"]) &&
        CallToolRequestSchema.safeParse(input).success
      );
    default:
      return false;
  }
}
export function createContextMcpHttp({ store }) {
  const pending = new Set(),
    controllers = new Set();
  let closed = false;
  async function run(input, { headers, authorize, signal }) {
    if (closed) return error(503, "service_closed");
    if (
      headers["mcp-session-id"] !== undefined ||
      (headers["mcp-protocol-version"] !== undefined &&
        !SUPPORTED_PROTOCOL_VERSIONS.includes(
          headers["mcp-protocol-version"],
        )) ||
      !valid(input)
    )
      return error(400, "invalid_mcp_request");
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(abort, 5000);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      keepAliveMs: 0,
      maxRequestBodySize: 8192,
    });
    const server = createContextMcp({
      read: (args) => store.read(authorize(), args),
      message: (id, args) => store.message(authorize(), id, args),
    });
    // SDK/protocol diagnostics may contain request data. Only fixed wire errors
    // leave this boundary, and Authorization never enters SDK request metadata.
    server.onerror = () => {};
    let stop;
    const stopped = new Promise((resolve) => {
      stop = () => resolve(null);
      controller.signal.addEventListener("abort", stop, { once: true });
      if (controller.signal.aborted) stop();
    });
    try {
      authorize();
      await server.connect(transport);
      const response = await Promise.race([
        transport.handleRequest(
          new Request("http://127.0.0.1/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: headers.accept ?? "",
              ...(headers["mcp-protocol-version"]
                ? { "mcp-protocol-version": headers["mcp-protocol-version"] }
                : {}),
            },
          }),
          { parsedBody: input },
        ),
        stopped,
      ]);
      if (!response) return error(503, "context_request_stopped");
      authorize();
      if (response.status === 202)
        return new Response(null, {
          status: 202,
          headers: { "cache-control": "no-store" },
        });
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > MAX_RESPONSE)
        return error(413, "context_response_too_large");
      const body = JSON.parse(new TextDecoder().decode(bytes));
      if (body.error)
        body.error = {
          code: Number.isSafeInteger(body.error.code)
            ? body.error.code
            : -32603,
          message: "Context request rejected",
        };
      authorize();
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    } catch (e) {
      return error(
        e?.code === "invalid_capability" ? 401 : 500,
        e?.code === "invalid_capability"
          ? "invalid_capability"
          : "context_request_failed",
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", stop);
      controllers.delete(controller);
      await server.close().catch(() => {});
    }
  }
  return {
    handle(input, options) {
      if (closed) return Promise.resolve(error(503, "service_closed"));
      if (pending.size >= 32)
        return Promise.resolve(error(503, "context_capacity_reached"));
      const work = run(input, options);
      pending.add(work);
      work.finally(() => pending.delete(work)).catch(() => {});
      return work;
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(pending);
    },
  };
}
