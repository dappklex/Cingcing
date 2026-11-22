import { build } from "esbuild";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
export async function buildOwnerCutoverEntry({
  root,
  home,
  supervisor,
  loader,
  candidate,
}) {
  const spec = {
    home,
    homeInode: (await lstat(home)).ino,
    supervisor,
    loader,
    loaderDigest: createHash("sha256")
      .update(await readFile(loader))
      .digest("hex"),
  };
  await build({
    absWorkingDir: root,
    entryPoints: ["scripts/fixtures/owner-pilot-cutover-entry.mjs"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: join(candidate, "main.mjs"),
    define: { __CINGCING_PRIVATE_REHEARSAL__: JSON.stringify(spec) },
    banner: {
      js: "import {createRequire as makeRequire} from 'node:module'; import {fileURLToPath as asPath} from 'node:url'; import {dirname as asDir} from 'node:path'; const require=makeRequire(import.meta.url), __filename=asPath(import.meta.url), __dirname=asDir(__filename);",
    },
  });
}
