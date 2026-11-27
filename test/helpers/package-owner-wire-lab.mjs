// Test host, Main and its original private factories share one esbuild module graph.
import { build } from "esbuild";
import { copyFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = process.argv[2];
await copyFile(
  join(root, "src/owner-codex-account-probe.py"),
  join(out, "owner-codex-account-probe.py"),
);
const common = {
  absWorkingDir: root,
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  banner: {
    js: "import {createRequire as _cr} from 'node:module';import {fileURLToPath as _fp} from 'node:url';import {dirname as _dp} from 'node:path';const require=_cr(import.meta.url), __filename=_fp(import.meta.url), __dirname=_dp(__filename);",
  },
};
await build({
  ...common,
  entryPoints: ["src/context-worker.mjs"],
  outfile: join(out, "context-worker.mjs"),
});
await build({
  ...common,
  entryPoints: ["test/prompt-integration.test.mjs"],
  outfile: join(out, "owner-host.test.mjs"),
  plugins: [
    {
      name: "fixture-relative-resources",
      setup(b) {
        b.onLoad({ filter: /\/test\/.*\.mjs$/ }, async ({ path }) => ({
          contents: (await readFile(path, "utf8")).replaceAll(
            "import.meta.url",
            JSON.stringify(pathToFileURL(path).href),
          ),
          resolveDir: dirname(path),
          loader: "js",
        }));
      },
    },
  ],
});
