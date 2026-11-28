#!/usr/bin/env node
// Test-local Claude Code stand-in. It records non-secret facts about the
// environment the adapter handed it, then behaves like the scripted stream
// stand-in (FAKE_CLAUDE_MODE / .fake-claude-mode). Values are never recorded:
// only key names, byte lengths, a SHA-256 of the auth token, and the fixed
// non-secret fixture marker. It never opens a network connection.
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const args = process.argv.slice(2);
const env = process.env;
writeFileSync(
  `${process.cwd()}/.claude-env-probe-${args.includes("--version") ? "version" : "session"}.json`,
  JSON.stringify({
    argv: args,
    keys: Object.keys(env).sort(),
    baseUrl: env.ANTHROPIC_BASE_URL ?? null,
    authTokenBytes: Buffer.byteLength(env.ANTHROPIC_AUTH_TOKEN ?? ""),
    authTokenSha256:
      env.ANTHROPIC_AUTH_TOKEN === undefined
        ? null
        : createHash("sha256").update(env.ANTHROPIC_AUTH_TOKEN).digest("hex"),
    apiKey:
      env.ANTHROPIC_API_KEY === undefined
        ? null
        : env.ANTHROPIC_API_KEY === "local-fixture-only"
          ? "local-fixture-only"
          : "other",
  }),
);
if (args.includes("--version")) {
  console.log("2.1.81 (Claude Code)");
  process.exit(0);
}
await import("./fake-claude-stream.mjs");
