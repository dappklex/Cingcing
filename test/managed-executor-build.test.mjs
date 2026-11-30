import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
const exec = promisify(execFile);
test("isolated worker bundle includes controller and provider/MCP dependencies and imports offline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "managed-build-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await exec(process.execPath, ["scripts/build.mjs"], {
    env: { ...process.env, CINGCING_BUILD_DIR: dir },
    maxBuffer: 1024 * 1024,
  });
  const text = await readFile(join(dir, "context-worker.mjs"), "utf8");
  for (const name of [
    "src/managed-conversation-executor.mjs",
    "src/managed-process-registry.mjs",
    "src/managed-provider-config.mjs",
    "src/codex-managed.mjs",
    "src/codex-context-mcp.mjs",
  ])
    assert.ok(text.includes(name), name);
  await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(pathToFileURL(join(dir, "context-worker.mjs")).href)});`,
    ],
    { timeout: 10000 },
  );
});
