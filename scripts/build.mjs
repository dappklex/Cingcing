import { build } from "esbuild";
import {
  mkdir,
  copyFile,
  readFile,
  writeFile,
  readdir,
  rm,
  realpath,
  lstat,
} from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const out = resolve(root, process.env.CINGCING_BUILD_DIR ?? "dist/cingcing");
const manifest = JSON.parse(await readFile("orca-plugin.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
if (pkg.version !== manifest.version)
  throw new Error(
    "package.json version must match orca-plugin.json before building.",
  );
// Never clean a source tree or an unrelated nonempty directory. Existing outputs
// carry an ownership marker; legacy output is only accepted at the default path.
async function canonical(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return join(
      await canonical(dirname(path)),
      path.slice(dirname(path).length + 1),
    );
  }
}
const actual = await canonical(out);
const actualRoot = await realpath(root);
const inside = relative(actualRoot, actual);
const isWithin = (path) =>
  path === "" ||
  (!path.startsWith("../") && path !== ".." && !isAbsolute(path));
const underDist = inside.startsWith("dist/");
if (isWithin(relative(actual, actualRoot)) || (isWithin(inside) && !underDist))
  throw new Error(
    "Unsafe build output: choose a dedicated directory under dist or outside the source tree.",
  );
try {
  if ((await lstat(out)).isSymbolicLink())
    throw new Error("Build output must not be a symlink.");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const marker = join(out, ".cingcing-build.json");
let entries = [];
try {
  entries = await readdir(out);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (entries.length) {
  let owned = false;
  try {
    owned =
      JSON.parse(await readFile(marker, "utf8")).format === "cingcing-build-v1";
  } catch {}
  if (!owned && out === join(root, "dist/cingcing")) {
    try {
      owned =
        JSON.parse(await readFile(join(out, "orca-plugin.json"), "utf8")).id ===
          "cingcing" && entries.includes("main.mjs");
    } catch {}
  }
  if (!owned)
    throw new Error(
      "Build output is nonempty and not owned by Cingcing. Choose an empty directory.",
    );
}
await mkdir(out, { recursive: true });
await writeFile(marker, JSON.stringify({ format: "cingcing-build-v1" }));
const mainBuild = await build({
  metafile: true,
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
if (!Object.hasOwn(mainBuild.metafile.inputs, "src/feishu-isolated.mjs"))
  throw new Error("Incomplete disabled isolated adapter bundle");
if (Object.hasOwn(mainBuild.metafile.inputs, "src/conversation-store.mjs"))
  throw new Error("Conversation storage must remain outside the default plugin bundle");
await copyFile("src/cli.mjs", `${out}/cli.mjs`);
await copyFile("src/owner-codex-account-probe.py", `${out}/owner-codex-account-probe.py`);
// The credential face loads its acceptance rule by a runtime URL literal
// (src/main.mjs), so the module must ship beside the bundle; the check below
// keeps it out of the main bundle itself.
await copyFile("src/claude-managed.mjs", `${out}/claude-managed.mjs`);
// The independent worker cannot resolve dependencies from the plugin install's
// parent checkout. Bundle its SDK transports and ledger; node:sqlite remains a
// built-in dependency of the explicitly selected Node >=24 service runtime.
const workerBuild = await build({
  metafile: true,
  entryPoints: ["src/context-worker.mjs"],
  outfile: `${out}/context-worker.mjs`,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
});
// The private worker must carry its controller and adapter/MCP dependencies;
// it cannot import them from the checkout after installation.
for (const input of [
  "managed-conversation-executor.mjs",
  "managed-provider-config.mjs",
  "managed-process-registry.mjs",
  "codex-managed.mjs",
  "codex-context-mcp.mjs",
])
  if (
    !Object.keys(workerBuild.metafile.inputs).some((path) =>
      path.endsWith("src/" + input),
    )
  )
    throw new Error("Incomplete private worker bundle");
// The default plugin bundle composes managed routes only through dynamic
// imports; SQLite, the provider adapters and the route modules stay outside it.
for (const input of [
  "src/conversation-store.mjs",
  "src/claude-managed.mjs",
  "src/managed-claude-routing.mjs",
  "src/managed-group-routing.mjs",
])
  if (Object.hasOwn(mainBuild.metafile.inputs, input))
    throw new Error("Managed route modules must remain outside the default plugin bundle");
// Opt-in standalone rehearsal. The default plugin loader never imports it.
await build({
  entryPoints: ["src/managed-group-routing.mjs"],
  outfile: `${out}/managed-group-routing.mjs`,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
});
// Opt-in Claude private-chat route, composed only by an explicit selection.
const claudeBuild = await build({
  metafile: true,
  entryPoints: ["src/managed-claude-routing.mjs"],
  outfile: `${out}/managed-claude-routing.mjs`,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
});
for (const input of [
  "managed-claude-routing.mjs",
  "claude-managed.mjs",
  "managed-conversation-executor.mjs",
  "managed-provider-config.mjs",
  "conversation-store.mjs",
  "context-service.mjs",
])
  if (
    !Object.keys(claudeBuild.metafile.inputs).some((path) =>
      path.endsWith("src/" + input),
    )
  )
    throw new Error("Incomplete Claude private-chat route bundle");
// Separate WS-only execution domain. Packaging does not select this adapter or
// qualify the loader/Owner. SDK discovery HTTP remains inside the SDK bundle;
// parent REST, Runtime, Store and model/provider modules must stay outside it.
const wsBuild = await build({
  metafile: true,
  entryPoints: ["src/feishu-ws-worker.mjs"],
  outfile: `${out}/feishu-ws-worker.mjs`,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
});
const wsInputs = Object.keys(wsBuild.metafile.inputs).map((p) =>
  p.replaceAll("\\", "/"),
);
const wsSourceInputs = new Set([
  "src/feishu-ws-worker.mjs",
  "src/feishu-ws-control.mjs",
  "src/feishu-inbound.mjs",
]);
if (
  [...wsSourceInputs].some((p) => !wsInputs.includes(p)) ||
  !wsInputs.some((p) => p.includes("node_modules/@larksuiteoapi/node-sdk/")) ||
  wsInputs.some((p) => !p.startsWith("node_modules/") && !wsSourceInputs.has(p))
)
  throw new Error("Invalid standalone Feishu WS worker dependency boundary");
for (const file of ["context-service.mjs", "conversation-store.mjs"])
  await rm(join(out, file), { force: true });
for (const file of ["panel.html", "panel.css", "panel.mjs", "owner-preparation-error.mjs"])
  await copyFile(`ui/${file}`, `${out}/${file}`);
await copyFile("orca-plugin.json", `${out}/orca-plugin.json`);
for (const file of ["README.md", "LICENSE", "CONTRIBUTING.md", "SECURITY.md"])
  await copyFile(file, `${out}/${file}`);
const publicDocs = [
  "install.md",
  "feishu-setup.md",
  "usage.md",
  "troubleshooting.md",
  "architecture.md",
  "releasing.md",
];
await rm(join(out, "docs"), { recursive: true, force: true });
await mkdir(join(out, "docs/images"), { recursive: true });
for (const file of publicDocs)
  await copyFile(`docs/${file}`, join(out, "docs", file));
for (const file of ["desktop-demo.png", "mobile-demo.png"])
  await copyFile(`docs/images/${file}`, join(out, "docs/images", file));
await writeFile(
  `${out}/package.json`,
  JSON.stringify(
    {
      name: "cingcing-orca-plugin",
      version: manifest.version,
      type: "module",
      private: true,
    },
    null,
    2,
  ),
);
for (const path of [
  manifest.main,
  ...manifest.contributes.panels.map((p) => p.entry),
])
  await readFile(`${out}/${path}`);
console.log(`Built ${out} (Orca ${manifest.engines.orca})`);
