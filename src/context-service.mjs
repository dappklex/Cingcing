import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { createContextMcpHttp } from "./context-mcp-http.mjs";

// Only the trusted service controller receives this object. HTTP exposes reads,
// never grant issuance, ingestion, registration or caller-supplied scope.
export async function createContextService({ store, clock = Date.now }) {
  const grants = new Map();
  let closed = false;
  const mcp = createContextMcpHttp({ store });
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    if (closed) return reply(503, { error: "service_closed" });
    if (
      req.headers.origin !== undefined ||
      req.headers.host !== `127.0.0.1:${server.address().port}`
    )
      return reply(403, { error: "untrusted_origin" });
    const isMcp = req.url === "/mcp";
    if (req.url !== "/v1/context" && !isMcp)
      return reply(404, { error: "not_found" });
    if (req.method !== "POST")
      return reply(isMcp ? 405 : 404, { error: "method_not_allowed" });
    const token = /^Bearer ([a-f0-9]{64})$/.exec(
      req.headers.authorization ?? "",
    )?.[1];
    const grant = token ? grants.get(token) : null;
    if (!grant || grant.expiresAt <= clock()) {
      if (token) grants.delete(token);
      return reply(401, { error: "invalid_capability" });
    }
    if (
      req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !==
      "application/json"
    )
      return reply(415, { error: "json_required" });
    const authorize = () => {
      if (closed || grants.get(token) !== grant || grant.expiresAt <= clock())
        throw Object.assign(new Error("invalid_capability"), {
          code: "invalid_capability",
        });
      return grant.scope;
    };
    try {
      if (Number(req.headers["content-length"]) > 8192)
        return reply(413, { error: "request_too_large" });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) return reply(413, { error: "request_too_large" });
        chunks.push(chunk);
      }
      // Revocation and expiry can occur while the request body is arriving.
      if (closed || grants.get(token) !== grant || grant.expiresAt <= clock())
        return reply(401, { error: "invalid_capability" });
      let input;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(400, { error: "invalid_json" });
      }
      if (isMcp) {
        const controller = new AbortController();
        const stop = () => controller.abort();
        req.once("aborted", stop);
        res.once("close", stop);
        try {
          const response = await mcp.handle(input, {
            headers: req.headers,
            authorize,
            signal: controller.signal,
          });
          const body = Buffer.from(await response.arrayBuffer());
          if (!res.destroyed && !res.writableEnded) {
            if (response.status < 400) authorize();
            res.writeHead(
              response.status,
              Object.fromEntries(response.headers),
            );
            res.end(body);
          }
        } finally {
          req.removeListener("aborted", stop);
          res.removeListener("close", stop);
        }
        return;
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return reply(400, { error: "invalid_arguments" });
      const allowed =
        input.tool === "read"
          ? ["tool", "after", "limit", "maxBytes", "includePeers"]
          : input.tool === "message"
            ? ["tool", "messageId", "includePeers"]
            : null;
      if (
        !allowed ||
        Object.keys(input).some((k) => !allowed.includes(k)) ||
        (input.includePeers !== undefined &&
          typeof input.includePeers !== "boolean")
      )
        return reply(400, { error: "invalid_arguments" });
      const { tool, ...options } = input;
      const result =
        tool === "read"
          ? store.read(grant.scope, options)
          : store.message(grant.scope, input.messageId, {
              includePeers: input.includePeers,
            });
      reply(200, { result });
    } catch (error) {
      if (error?.code === "invalid_capability")
        return reply(401, { error: "invalid_capability" });
      const denied = /scope/.test(error.message);
      reply(denied ? 403 : error instanceof TypeError ? 400 : 500, {
        error: denied
          ? "scope_denied"
          : error instanceof TypeError
            ? "invalid_arguments"
            : "context_read_failed",
      });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    grant(scope, { ttlMs = 900000 } = {}) {
      if (closed) throw new Error("Service closed");
      for (const [token, grant] of grants)
        if (grant.expiresAt <= clock()) grants.delete(token);
      if (grants.size >= 512) throw new Error("Capability capacity reached");
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86400000)
        throw new TypeError("Invalid grant duration");
      const bound = Object.freeze({
        projectId: scope.projectId,
        channelId: scope.channelId,
        agentId: scope.agentId,
        canReadPeers: scope.canReadPeers === true,
      });
      store.conversation(bound); // Validate membership before creating a capability.
      const token = randomBytes(32).toString("hex");
      grants.set(token, { scope: bound, expiresAt: clock() + ttlMs });
      return token;
    },
    revoke(token) {
      grants.delete(token);
    },
    revokeChannel({ projectId, channelId }) {
      for (const [token, g] of grants)
        if (g.scope.projectId === projectId && g.scope.channelId === channelId)
          grants.delete(token);
    },
    async close() {
      if (closed) return;
      closed = true;
      grants.clear();
      await mcp.close();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
