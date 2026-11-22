#!/usr/bin/env node
// Real child + official SDK. The server is the actual createContextService.
import { readFile, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Ajv from "ajv";
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.167.0\n");
  process.exit(0);
}
const configText = await readFile(
  join(process.env.CODEX_HOME, "config.toml"),
  "utf8",
);
const endpoint = JSON.parse(configText.match(/^url = (.+)$/m)[1]);
const tokenEnv = JSON.parse(
  configText.match(/^bearer_token_env_var = (.+)$/m)[1],
);
const record = (file, value) => appendFile(file, JSON.stringify(value) + "\n");
await writeFile(
  ".joint-process.json",
  JSON.stringify({
    pid: process.pid,
    argv: process.argv,
    home: process.env.CODEX_HOME,
    config: configText,
    envKeys: Object.keys(process.env),
  }),
);
const ajv = new Ajv({ strict: false, validateFormats: false });
for (const [id, name] of [
  ["base", "codex-0.167.0-contract.json"],
  ["mcp", "codex-0.167.0-mcp-contract.json"],
])
  ajv.addSchema(
    JSON.parse(await readFile(new URL(name, import.meta.url), "utf8")),
    id,
  );
const validators = new Map();
function check(name, value, root = "base") {
  const key = root + name;
  if (!validators.has(key))
    validators.set(key, ajv.compile({ $ref: `${root}#/definitions/${name}` }));
  if (!validators.get(key)(value))
    throw Error("joint protocol schema mismatch: " + name);
}
async function send(value) {
  const frame = JSON.stringify(value);
  const items = value.params?.turn?.items;
  const sizes = items?.map((item) => ({
    type: item.type,
    bytes: Buffer.byteLength(JSON.stringify(item)),
  }));
  await record(".joint-frames.jsonl", {
    method: value.method ?? "response",
    bytes: Buffer.byteLength(frame) + 1,
    ...(sizes
      ? {
          mcpBytes: sizes
            .filter((s) => s.type === "mcpToolCall")
            .reduce((n, s) => n + s.bytes, 0),
          otherBytes: sizes
            .filter((s) => s.type !== "mcpToolCall")
            .reduce((n, s) => n + s.bytes, 0),
          envelopeBytes:
            Buffer.byteLength(
              JSON.stringify({
                ...value,
                params: {
                  ...value.params,
                  turn: { ...value.params.turn, items: [] },
                },
              }),
            ) + Math.max(0, items.length - 1),
        }
      : {}),
    ...(value.params?.item
      ? { itemBytes: Buffer.byteLength(JSON.stringify(value.params.item)) }
      : {}),
  });
  await new Promise((resolve, reject) =>
    process.stdout.write(frame + "\n", (e) => (e ? reject(e) : resolve())),
  );
}
const notify = (method, params) => send({ method, params });
const answer = (id, text) => ({
  type: "agentMessage",
  id: "answer-" + id,
  text,
  phase: "final_answer",
  memoryCitation: null,
  delivery: null,
  questions: null,
});
const turn = (id, status = "inProgress", items = []) => ({
  id,
  rootTurnId: id,
  items,
  itemsView: "full",
  status,
  error: null,
  startedAt: 1,
  completedAt: status === "inProgress" ? null : 2,
  durationMs: null,
});
const thread = () => ({
  id: "joint-thread",
  sessionId: "joint-session",
  forkedFromId: null,
  parentThreadId: null,
  preview: "",
  ephemeral: true,
  section: null,
  sectionEnteredAt: null,
  projectId: null,
  historyMode: "paginated",
  modelProvider: "fake",
  model: "fake-model",
  reasoningEffort: null,
  createdAt: 1,
  updatedAt: 1,
  recencyAt: 1,
  status: { type: "idle" },
  path: null,
  cwd: process.cwd(),
  cliVersion: "0.167.0",
  originator: "cingcing",
  source: { custom: "cingcing" },
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});
const client = new Client({ name: "joint-fake-codex", version: "0.167.0" });
let tools,
  connected = false,
  initialized = false,
  opened = false,
  count = 0;
const summarize = (result) => {
  const rows =
    result.structuredContent?.items ??
    (result.structuredContent?.body !== undefined
      ? [result.structuredContent]
      : []);
  return {
    isError: result.isError === true,
    bodies: rows.map((r) => ({
      id: r.id,
      bytes: typeof r.body === "string" ? Buffer.byteLength(r.body) : null,
      digest:
        typeof r.body === "string"
          ? createHash("sha256").update(r.body).digest("hex")
          : null,
      ...(typeof r.body === "string" && Buffer.byteLength(r.body) <= 200
        ? { text: r.body }
        : {}),
    })),
  };
};
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  check("JSONRPCMessage", request);
  await record(".joint-rpc.jsonl", request);
  if (request.method === "initialize") {
    check("InitializeParams", request.params);
    const result = {
      userAgent: "joint-fake/0.167.0",
      codexHome: process.env.CODEX_HOME,
      platformFamily: "unix",
      platformOs: "macos",
    };
    if (JSON.parse(await readFile(".joint-case.json", "utf8")).startupOversized)
      result.userAgent = "x".repeat(8 * 1024 * 1024);
    check("InitializeResponse", result);
    await send({ id: request.id, result });
  } else if (request.method === "initialized") initialized = true;
  else if (request.method === "config/read") {
    check("ConfigReadParams", request.params, "mcp");
    const result = {
      config: {
        mcp_servers: {
          cingcing_context: {
            url: endpoint,
            bearer_token_env_var: tokenEnv,
            enabled_tools: ["conversation_read", "message_get"],
            required: true,
            startup_timeout_sec: 5,
          },
        },
        shell_environment_policy: { inherit: "none" },
        projects: { [process.cwd()]: { trust_level: "untrusted" } },
      },
      origins: {},
      layers: null,
    };
    check("ConfigReadResponse", result, "mcp");
    await send({ id: request.id, result });
  } else if (request.method === "thread/start") {
    if (!initialized || opened) throw Error("joint ownership violation");
    check("ThreadStartParams", request.params);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: {
          headers: { Authorization: `Bearer ${process.env[tokenEnv]}` },
          redirect: "error",
        },
        fetch: async (url, options) => {
          if (String(url) !== endpoint) throw Error("joint endpoint changed");
          const response = await fetch(url, options);
          const bytes = (await response.clone().arrayBuffer()).byteLength;
          let rpcMethod;
          if (typeof options?.body === "string")
            rpcMethod = JSON.parse(options.body).method;
          await record(".joint-http.jsonl", {
            method: options?.method ?? "GET",
            rpcMethod,
            status: response.status,
            bytes,
            session: response.headers.has("mcp-session-id"),
          });
          return response;
        },
      }),
    );
    tools = (await client.listTools()).tools;
    connected = true;
    opened = true;
    const result = {
      thread: thread(),
      model: "fake-model",
      modelProvider: "fake",
      serviceTier: null,
      disabledPluginIds: [],
      cwd: process.cwd(),
      instructionSources: [],
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "readOnly", networkAccess: false },
      reasoningEffort: null,
    };
    check("ThreadStartResponse", result);
    await send({ id: request.id, result });
  } else if (request.method === "mcpServerStatus/list") {
    check("ListMcpServerStatusParams", request.params, "mcp");
    const result = {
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
          toolsError: null,
          resources: [],
          resourceTemplates: [],
          authStatus: "bearerToken",
        },
      ],
      nextCursor: null,
    };
    check("ListMcpServerStatusResponse", result, "mcp");
    await send({ id: request.id, result });
  } else if (request.method === "turn/start") {
    check("TurnStartParams", request.params);
    const id = "joint-turn-" + ++count,
      plan = JSON.parse(await readFile(".joint-case.json", "utf8")),
      items = [];
    await send({ id: request.id, result: { turn: turn(id) } });
    await notify("turn/started", { threadId: "joint-thread", turn: turn(id) });
    if (plan.oversizedFrame) {
      await notify("thread/status/changed", {
        threadId: "joint-thread",
        status: { type: "active", activeFlags: [] },
        padding: "x".repeat(8 * 1024 * 1024),
      });
      continue;
    }
    if (plan.turnWireFlood) {
      for (let i = 0; i < 150; i++)
        await notify("thread/status/changed", {
          threadId: "joint-thread",
          status: { type: "active", activeFlags: [] },
          padding: "x".repeat(100000),
        });
    }
    for (const [i, size] of (plan.extraPlanBytes ?? []).entries()) {
      const item = { type: "plan", id: "plan-" + i, text: "x".repeat(size) };
      await notify("item/started", {
        threadId: "joint-thread",
        turnId: id,
        item,
        startedAtMs: 1000,
      });
      await notify("item/completed", {
        threadId: "joint-thread",
        turnId: id,
        item,
        completedAtMs: 2000,
      });
      items.push(item);
    }
    for (const [i, call] of (plan.calls ?? []).entries()) {
      const prefix = plan.escapeIds ? "\u0001" : "i";
      const suffix = `${count}-${i}`;
      const item = {
        type: "mcpToolCall",
        id:
          prefix.repeat(Math.max(0, (plan.itemIdBytes ?? 48) - suffix.length)) +
          suffix,
        server: "cingcing_context",
        tool: call.name,
        status: "inProgress",
        arguments: call.arguments ?? {},
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: true,
        result: null,
        error: null,
        durationMs: null,
      };
      check("ThreadItem", item);
      await notify("item/started", {
        threadId: "joint-thread",
        turnId: id,
        item,
        startedAtMs: 1000,
      });
      await writeFile(".joint-tool-started", "started");
      try {
        const result = await client.callTool(call);
        await record(".joint-results.jsonl", {
          turnId: id,
          tool: call.name,
          ...summarize(result),
        });
        if (result.isError) throw Error("bounded tool rejection");
        item.status = "completed";
        item.result = {
          content: result.content,
          structuredContent: result.structuredContent ?? null,
          _meta: result._meta ?? null,
        };
      } catch {
        item.status = "failed";
        item.error = { message: "Context tool unavailable" };
        await record(".joint-tool-failures.jsonl", {
          turnId: id,
          tool: call.name,
        });
      }
      check("ThreadItem", item);
      await notify("item/completed", {
        threadId: "joint-thread",
        turnId: id,
        item,
        completedAtMs: 2000,
      });
      items.push(item);
    }
    const final = answer(id, plan.finalText ?? "joint result " + count);
    check("ThreadItem", final);
    // Exercise payload repeated in started/completed and the full terminal view.
    await notify("item/started", {
      threadId: "joint-thread",
      turnId: id,
      item: { ...final, text: "" },
      startedAtMs: 1000,
    });
    await notify("item/agentMessage/delta", {
      threadId: "joint-thread",
      turnId: id,
      itemId: final.id,
      delta: final.text,
    });
    await notify("item/completed", {
      threadId: "joint-thread",
      turnId: id,
      item: final,
      completedAtMs: 2000,
    });
    items.push(final);
    const done = {
      threadId: "joint-thread",
      turn: turn(id, "completed", items),
    };
    if (plan.envelopePadding) done.turn.padding = "x".repeat(129 * 1024);
    check("TurnCompletedNotification", done);
    await notify("turn/completed", done);
  } else throw Error("joint unexpected client method");
}
