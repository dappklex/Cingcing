import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);

test("built worker imports in a clean ESM process without CommonJS globals", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Build separately: testing must never reload the enabled development plugin.
  await execute(process.execPath, ["scripts/build.mjs"], {
    env: { ...process.env, CINGCING_BUILD_DIR: dir },
  });
  const bundle = join(dir, "main.mjs");
  const probe = join(dir, "probe.mjs");
  await writeFile(
    probe,
    `import assert from 'node:assert/strict';\nassert.equal(typeof globalThis.__dirname,'undefined');\nconst plugin=await import(${JSON.stringify(pathToFileURL(bundle).href)});\nassert.equal(typeof plugin.default,'function');\nconsole.log('ESM bundle loaded');\n`,
  );
  const result = await execute(process.execPath, [probe]);
  assert.match(result.stdout, /ESM bundle loaded/);
});
