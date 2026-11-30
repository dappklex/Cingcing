import { createServer } from "node:http";
import { types } from "node:util";
import { randomBytes } from "node:crypto";
import { createContextMcpHttp } from "./context-mcp-http.mjs";
import { createContextHttpBudget } from "./context-http-budget.mjs";

// INTERNAL exact producer provenance. Never exposed on service/HTTP/MCP/IPC.
const services = new WeakMap();
const unavailable = () =>
  Object.assign(new Error("Context grant scope unavailable"), {
    code: "context_control_failed",
    outcome: "not_submitted",
  });
const denied = () =>
  Object.assign(new Error("Context grant scope denied"), {
    code: "authorization_revoked",
    outcome: "not_submitted",
  });
function ownRecord(value, required, optional = []) {
  if (
    !value ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    !required.every((k) => Object.hasOwn(value, k)) ||
    Reflect.ownKeys(value).some(
      (k) =>
        ![...required, ...optional].includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), "value") ||
        !Object.getOwnPropertyDescriptor(value, k).enumerable,
    )
  )
    throw unavailable();
}
function scopeCopy(input, peers = false) {
  ownRecord(
    input,
    ["projectId", "channelId", "agentId"],
    peers ? ["canReadPeers"] : [],
  );
  const out = {};
  for (const k of ["projectId", "channelId", "agentId"]) {
    const v = input[k];
    if (
      typeof v !== "string" ||
      !v.trim() ||
      !v.isWellFormed() ||
      v.includes("\0") ||
      Buffer.byteLength(v) > 512
    )
      throw unavailable();
    out[k] = v;
  }
  if (peers) out.canReadPeers = input.canReadPeers === true;
  return Object.freeze(out);
}
const scopeKey = (s) => JSON.stringify([s.projectId, s.channelId, s.agentId]);
function exactService(input) {
  ownRecord(input, ["service", "scope"]);
  const scope = scopeCopy(input.scope),
    state = services.get(input.service);
  if (!state || state.closed) throw unavailable();
  return { state, scope };
}
function inventory(state, scope) {
  // Deliberately no clock/expiry inference: include ALL retained grants.
  return Object.freeze(
    [...state.grants]
      .filter(([, g]) => scopeKey(g.scope) === scopeKey(scope))
      .map(([token, g]) => Object.freeze({ token, scope: g.scope })),
  );
}
export function snapshotContextServiceGrants(input) {
  const { state, scope } = exactService(input);
  return inventory(state, scope);
}
export function bindContextServiceScope(input) {
  const { state, scope } = exactService(input),
    key = scopeKey(scope);
  if (state.bindings.has(key) || state.bindings.size >= 64) throw unavailable();
  // Snapshot and installation are one synchronous, callback-free operation.
  const existing = inventory(state, scope),
    record = { retired: false };
  state.bindings.set(key, record);
  return Object.freeze({
    inventory: existing,
    fence() {
      record.retired = true;
      for (const [token, g] of state.grants)
        if (scopeKey(g.scope) === key) state.grants.delete(token);
    },
  });
}

// Only the trusted service controller receives this object. HTTP exposes reads,
// never grant issuance, ingestion, registration or caller-supplied scope.
export async function createContextService({ store, clock = Date.now }) {
  const grants = new Map(),
    bindings = new Map(),
    producer = { grants, bindings, closed: false };
  let closed = false;
  const mcp = createContextMcpHttp({ store });
  const budget = createContextHttpBudget();
  const server = createServer(async (req, res) => {
    const lease = budget.admit(req, res);
    if (!lease) return;
    const reply = (status, body) => lease.reply(status, body);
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
      lease.assertActive();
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
        lease.assertActive();
        size += chunk.length;
        if (size > 8192) return reply(413, { error: "request_too_large" });
        chunks.push(chunk);
      }
      // Revocation and expiry can occur while the request body is arriving.
      if (closed || grants.get(token) !== grant || grant.expiresAt <= clock())
        return reply(401, { error: "invalid_capability" });
      lease.assertActive();
      let input;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(400, { error: "invalid_json" });
      }
      if (isMcp) {
        authorize();
        const response = await mcp.handle(input, {
          headers: req.headers,
          authorize,
          signal: lease.signal,
        });
        const body = Buffer.from(await response.arrayBuffer());
        if (!lease.signal.aborted && !res.destroyed && !res.writableEnded) {
          lease.assertActive();
          if (response.status < 400) authorize();
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(body);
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
      const scope = authorize();
      const result =
        tool === "read"
          ? store.read(scope, options)
          : store.message(scope, input.messageId, {
              includePeers: input.includePeers,
            });
      authorize();
      reply(200, { result });
    } catch (error) {
      if (lease.signal.aborted) return;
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
  const service = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    grant(scope, options = {}) {
      const bound = scopeCopy(scope, true),
        key = scopeKey(bound);
      const current = () => {
        if (closed || bindings.get(key)?.retired) throw denied();
      };
      current();
      ownRecord(options, [], ["ttlMs"]);
      const { ttlMs = 900000 } = options;
      for (const [token, grant] of grants)
        if (grant.expiresAt <= clock()) grants.delete(token);
      if (grants.size >= 512) throw new Error("Capability capacity reached");
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86400000)
        throw new TypeError("Invalid grant duration");
      store.conversation(bound); // Validate membership before creating a capability.
      current();
      const token = randomBytes(32).toString("hex"),
        expiresAt = clock() + ttlMs;
      current(); // clock/Store reentry cannot publish after a scope fence.
      grants.set(token, { scope: bound, expiresAt });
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
      producer.closed = true;
      grants.clear();
      budget.close();
      await mcp.close();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
  services.set(service, producer);
  return service;
}
