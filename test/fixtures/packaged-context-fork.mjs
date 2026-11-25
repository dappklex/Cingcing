// Optional test-runner preload. Launch a worker built in a temporary directory
// when the regular integration fixture forks this checkout's Context worker.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(process.env.CINGCING_BUILD_DIR);
assert.ok(
  root.startsWith(realpathSync(tmpdir()) + sep) ||
    root.startsWith(realpathSync("/tmp") + sep),
);
assert.equal(
  JSON.parse(readFileSync(join(root, ".cingcing-build.json"), "utf8")).format,
  "cingcing-build-v1",
);
const source = fileURLToPath(
  new URL("../../src/context-worker.mjs", import.meta.url),
);
const worker = realpathSync(join(root, "context-worker.mjs"));
assert.equal(worker, join(root, "context-worker.mjs"));
const fork = childProcess.fork;
childProcess.fork = (entry, args, options) => {
  const path = entry instanceof URL ? fileURLToPath(entry) : entry;
  return fork(path === source ? worker : entry, args, options);
};
syncBuiltinESMExports();
