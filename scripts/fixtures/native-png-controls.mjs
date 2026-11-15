// Test-only PRIVATE capsule copies; no native process/command/worker execution.
import {
  mkdtemp,
  cp,
  mkdir,
  rm,
  writeFile,
  readFile,
  unlink,
  symlink,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
export async function withPrivateCapsule(fn) {
  const directory = await mkdtemp("/private/tmp/cingcing-png-node-control-");
  try {
    await mkdir(join(directory, "scripts"));
    await mkdir(join(directory, "native"));
    await cp(join(root, "native/png"), join(directory, "native/png"), {
      recursive: true,
    });
    await cp(join(root, "native/image"), join(directory, "native/image"), {
      recursive: true,
    });
    await cp(
      join(root, "scripts/qualify-native-png.mjs"),
      join(directory, "scripts/qualify-native-png.mjs"),
    );
    const module = await import(
      pathToFileURL(join(directory, "scripts/qualify-native-png.mjs"))
    );
    return await fn({
      directory,
      module,
      change: async (path, content) =>
        writeFile(join(directory, path), content),
      remove: async (path) => unlink(join(directory, path)),
      read: async (path) => readFile(join(directory, path), "utf8"),
      link: async (path, target) => symlink(target, join(directory, path)),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Test-only exact capture export from a private copy. Closed Node scripts only;
// these are TOOL-supervisor controls, NOT native callback/codec qualification.
export async function fixedNodeToolControl(name) {
  const scripts = {
    closed: 'process.stdout.write("7\\n");',
    overflow: "process.stdout.write(Buffer.alloc(65537, 49));",
  };
  if (!Object.hasOwn(scripts, name)) throw Error("unknown fixed control");
  const directory = await mkdtemp("/private/tmp/cingcing-png-tool-control-");
  let unknown = false;
  try {
    const source = await readFile(
      join(root, "scripts/qualify-native-png.mjs"),
      "utf8",
    );
    const modulePath = join(directory, "private-capture.mjs");
    await writeFile(modulePath, source + "\nexport {capture};\n", {
      mode: 0o600,
    });
    const module = await import(pathToFileURL(modulePath));
    const record = { directory, tools: [] };
    const result = await module.capture(
      process.execPath,
      ["-e", scripts[name]],
      record,
      "node-" + name,
    );
    return result.receipt;
  } catch (e) {
    unknown = e.code === "CLEANUP_UNCONFIRMED";
    throw e;
  } finally {
    if (!unknown) await rm(directory, { recursive: true, force: true });
    // Unknown actual tool ownership retains the private artifact directory and
    // module-owned captured refs. No test helper force-kills/releases them.
  }
}
