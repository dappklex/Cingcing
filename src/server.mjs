import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

export async function createBridge(runtime, candidatePending = () => false) {
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    if (
      req.headers.origin ||
      req.headers.host !== `127.0.0.1:${server.address().port}`
    )
      return reply(403, { ok: false, error: "不接受浏览器或非本机请求。" });
    if (req.method !== "POST" || req.url !== "/v1/action")
      return reply(404, { ok: false, error: "未知接口。" });
    if (!req.headers["content-type"]?.startsWith("application/json"))
      return reply(415, { ok: false, error: "需要 JSON。" });
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) {
          reply(413, { ok: false, error: "请求过大。" });
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(400, { ok: false, error: "无效 JSON。" });
      }
      if (!body || typeof body.projectId !== "string")
        return reply(400, { ok: false, error: "缺少项目。" });
      const supplied = req.headers.authorization?.replace(/^Bearer /, "");
      if (!supplied) return reply(401, { ok: false, error: "项目凭证无效。" });
      // R1 scope resolution: the project token means the whole project; any
      // per-target token pins the caller to that target for the whole call.
      // Nothing else authenticates, and the caller cannot self-report a
      // target — the token decides.
      const matches = (expected) =>
        !!expected &&
        Buffer.byteLength(expected) === Buffer.byteLength(supplied) &&
        timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
      let scope = {};
      const perTarget = runtime.targetTokens?.get(body.projectId);
      if (perTarget) {
        for (const [targetId, token] of perTarget) {
          if (matches(token)) {
            scope = { targetId };
            break;
          }
        }
      }
      if (!scope.targetId && !matches(runtime.tokens.get(body.projectId)))
        return reply(401, { ok: false, error: "项目凭证无效。" });
      if (candidatePending())
        return reply(503, { ok: false, error: "candidate_admission_pending" });
      const result = await runtime.agentAction(body.projectId, body, scope);
      reply(200, { ok: true, result });
    } catch (error) {
      reply(400, {
        ok: false,
        error:
          error instanceof Error ? error.message.slice(0, 240) : "请求失败。",
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
      }),
  };
}
