import { build } from "esbuild";
import { mkdir, copyFile, cp, readFile, writeFile } from "node:fs/promises";
const out = process.env.CINGCING_BUILD_DIR ?? "dist/cingcing";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["src/main.mjs"],
  outfile: `${out}/main.mjs`,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
});
await copyFile("src/cli.mjs", `${out}/cli.mjs`);
for (const file of ["panel.html", "panel.css", "panel.mjs"])
  await copyFile(`ui/${file}`, `${out}/${file}`);
await copyFile("orca-plugin.json", `${out}/orca-plugin.json`);
for (const file of ["README.md", "LICENSE"])
  await copyFile(file, `${out}/${file}`);
await cp("docs", `${out}/docs`, { recursive: true });
await writeFile(
  `${out}/package.json`,
  JSON.stringify(
    {
      name: "cingcing-orca-plugin",
      version: "0.1.0",
      type: "module",
      private: true,
    },
    null,
    2,
  ),
);
const manifest = JSON.parse(await readFile(`${out}/orca-plugin.json`));
for (const path of [
  manifest.main,
  ...manifest.contributes.panels.map((p) => p.entry),
])
  await readFile(`${out}/${path}`);
console.log(`Built ${out} (Orca ${manifest.engines.orca})`);
