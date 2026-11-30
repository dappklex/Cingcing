#!/usr/bin/env node
// Offline redirect probe for the reviewed CLI build (Claude Code 2.1.81).
// Question: when the configured model endpoint answers with a redirect to a
// different origin, does the CLI forward its credential headers there?
// Two loopback servers only, one synthetic token, the real CLI in an isolated
// temporary HOME. No real gateway, no real model, no production credential.
// Output is non-secret: header names, and for the two credential headers only
// null | "synthetic" | "other". Exit code 0 means the probe completed.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";

const execute = promisify(execFile);
const VERSION = "2.1.81";
const SYNTHETIC = "synthetic-redirect-probe-" + "t".repeat(29);
// A non-secret placeholder, to learn whether the two credential headers are
// sourced independently by the CLI.
const PLACEHOLDER = "placeholder-not-a-credential";
// Never the value: absent | empty | synthetic | placeholder | other, plus length.
const classify = (value, expected) =>
  value === undefined
    ? "absent"
    : value === ""
      ? "empty"
      : value === expected
        ? "synthetic"
        : value === PLACEHOLDER || value === `Bearer ${PLACEHOLDER}`
          ? "placeholder"
          : "other";
const facts = (req) => ({
  method: req.method,
  url: req.url,
  headerNames: Object.keys(req.headers).sort(),
  authorization: classify(req.headers.authorization, `Bearer ${SYNTHETIC}`),
  xApiKey: classify(req.headers["x-api-key"], SYNTHETIC),
});
const listen = async (handler) => {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: "http://127.0.0.1:" + server.address().port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
};

// The configured endpoint: every request is recorded and redirected with 307
// (method and body preserved) to the landing server, a different origin.
async function redirector(target) {
  const seen = [];
  const server = await listen((req, res) => {
    seen.push(facts(req));
    req.resume();
    res.writeHead(307, { location: target + "/v1/messages" });
    res.end();
  });
  return { seen, ...server };
}

// The landing server: records what arrives and answers one Anthropic Messages
// SSE reply, so a followed redirect would lead to a real CLI result.
async function landing() {
  const seen = [];
  const server = await listen(async (req, res) => {
    seen.push(facts(req));
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (!req.url.startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type, fields) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      send("message_start", {
        message: {
          id: "msg_redirect_probe",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } });
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      });
      send("message_stop", {});
      res.end();
    } catch (error) {
      res.destroy(error);
    }
  });
  return { seen, ...server };
}

async function runCli(executable, cwd, home, endpoint, credentialEnv) {
  const child = spawn(
    executable,
    [
      "--bare",
      "-p",
      "Reply only OK.",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--tools", "",
      "--disable-slash-commands",
      "--setting-sources", "",
      "--model", "glm-5.4",
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        ANTHROPIC_BASE_URL: endpoint,
        ...credentialEnv,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        NO_PROXY: "127.0.0.1,localhost",
      },
    },
  );
  const closed = once(child, "close");
  closed.catch(() => {});
  child.stderr.resume();
  const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
  const lines = createInterface({ input: child.stdout });
  const events = [];
  for await (const line of lines) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object")
        events.push({
          type: e.type,
          subtype: e.subtype,
          is_error: e.is_error,
          result: typeof e.result === "string" ? e.result.slice(0, 200) : null,
        });
    } catch {}
  }
  const [code] = await closed;
  clearTimeout(timer);
  return { exitCode: code, result: events.find((e) => e.type === "result") ?? null, eventTypes: events.map((e) => e.type + (e.subtype ? ":" + e.subtype : "")) };
}

const located = process.env.CLAUDE_PROBE_EXECUTABLE ??
  (await execute("which", ["claude"], { env: { PATH: process.env.PATH } })).stdout.trim();
const executable = await realpath(located);
let version;
try {
  ({ stdout: version } = await execute(executable, ["--version"], {
    env: { PATH: process.env.PATH },
    timeout: 20000,
  }));
} catch {
  console.error("CLI not executable");
  process.exit(2);
}
if (!version.trim().startsWith(VERSION + " ")) {
  console.error(`Expected Claude Code ${VERSION}, found ${version.trim()}`);
  process.exit(2);
}
const root = await mkdtemp(join(tmpdir(), "cingcing-redirect-probe-"));
const b = await landing();
const a = await redirector(b.endpoint);
const report = { version: version.trim(), redirect: a.endpoint + " -> " + b.endpoint, variants: [] };
try {
  for (const [name, credentialEnv] of [
    ["ANTHROPIC_AUTH_TOKEN", { ANTHROPIC_AUTH_TOKEN: SYNTHETIC }],
    ["ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: SYNTHETIC }],
    ["both", { ANTHROPIC_AUTH_TOKEN: SYNTHETIC, ANTHROPIC_API_KEY: SYNTHETIC }],
    [
      "ANTHROPIC_AUTH_TOKEN + placeholder ANTHROPIC_API_KEY",
      { ANTHROPIC_AUTH_TOKEN: SYNTHETIC, ANTHROPIC_API_KEY: PLACEHOLDER },
    ],
  ]) {
    // A fresh isolated HOME and working directory per variant.
    const home = await mkdtemp(join(root, "home-"));
    a.seen.length = 0;
    b.seen.length = 0;
    const cli = await runCli(executable, home, home, a.endpoint, credentialEnv);
    // Copies: the record arrays are reused for the next variant.
    report.variants.push({
      credentialEnv: name,
      redirectorRequests: [...a.seen],
      landingRequests: [...b.seen],
      cli,
    });
  }
} finally {
  await a.close();
  await b.close();
  await rm(root, { recursive: true, force: true });
}
const text = JSON.stringify(report, null, 2);
if (text.includes(SYNTHETIC) || text.includes("synthetic-redirect-probe")) {
  console.error("Refusing to print: the output would contain the synthetic value");
  process.exit(1);
}
console.log(text);
