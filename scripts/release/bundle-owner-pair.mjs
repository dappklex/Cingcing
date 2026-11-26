import { join } from "node:path";
import { build } from "esbuild";

export async function bundleOwnerPair(root, site) {
  for (const [entry, folder] of [
    ["owner-pilot-entry", site.candidate],
    ["owner-pilot-fallback", site.fallback],
  ])
    await build({
      absWorkingDir: root,
      entryPoints: [`scripts/release/${entry}.mjs`],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: join(folder, "main.mjs"),
      define: { __CINGCING_OWNER_SITE__: JSON.stringify(site) },
      banner: {
        js: "import { createRequire as _require } from 'node:module';import {fileURLToPath as _path} from 'node:url';import {dirname as _dir} from 'node:path';const require=_require(import.meta.url),__filename=_path(import.meta.url),__dirname=_dir(__filename);",
      },
    });
}
