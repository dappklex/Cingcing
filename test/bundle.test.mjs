import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readdir,
  readFile,
  copyFile,
  symlink,
} from "node:fs/promises";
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

test("reused package excludes planted private and stale docs and aligns manifest version", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-public-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { env: { ...process.env, CINGCING_BUILD_DIR: dir } };
  await execute(process.execPath, ["scripts/build.mjs"], options);
  await mkdir(join(dir, "docs/superpowers/plans"), { recursive: true });
  await writeFile(join(dir, "docs/acceptance.md"), "private stale report");
  await writeFile(
    join(dir, "docs/superpowers/plans/private.md"),
    "private stale plan",
  );
  await execute(process.execPath, ["scripts/build.mjs"], options);
  assert.deepEqual((await readdir(join(dir, "docs"))).sort(), [
    "architecture.md",
    "feishu-setup.md",
    "images",
    "install.md",
    "releasing.md",
    "troubleshooting.md",
    "usage.md",
  ]);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const manifest = JSON.parse(
    await readFile(join(dir, "orca-plugin.json"), "utf8"),
  );
  assert.equal(pkg.version, manifest.version);
});

test("build refuses a source root or unowned nonempty output without removing docs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-unowned-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs/keep.md"), "must survive");
  for (const out of [process.cwd(), dir, join(process.cwd(), "docs")]) {
    await assert.rejects(
      execute(process.execPath, ["scripts/build.mjs"], {
        env: { ...process.env, CINGCING_BUILD_DIR: out },
      }),
    );
  }
  assert.equal(
    await readFile(join(dir, "docs/keep.md"), "utf8"),
    "must survive",
  );
});

test("version mismatch fails before creating any output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "scripts"));
  await copyFile("scripts/build.mjs", join(dir, "scripts/build.mjs"));
  await symlink(
    join(process.cwd(), "node_modules"),
    join(dir, "node_modules"),
    "dir",
  );
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ type: "module", version: "9.9.9" }),
  );
  await copyFile("orca-plugin.json", join(dir, "orca-plugin.json"));
  await assert.rejects(
    execute(process.execPath, [join(dir, "scripts/build.mjs")], {
      env: { ...process.env, CINGCING_BUILD_DIR: join(dir, "dist/package") },
    }),
    (error) => {
      assert.match(error.stderr, /version must match/);
      return true;
    },
  );
  await assert.rejects(readdir(join(dir, "dist")), { code: "ENOENT" });
});
