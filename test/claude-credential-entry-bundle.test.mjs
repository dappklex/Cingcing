// The `set-claude-credential` panel loads its acceptance rule through a
// runtime URL literal (`new URL("./claude-managed.mjs", import.meta.url)`),
// which resolves beside the BUNDLE file, not beside src/. The build must
// therefore emit that module beside every artifact it ships, or the face
// works from the source tree and dies with ERR_MODULE_NOT_FOUND in any
// packaged plugin — the stock build, the owner-pilot candidate and the
// rollback fallback alike. These tests run the real build into a throwaway
// dir and call the face on the built bundles themselves. Fixture facts
// only: synthetic values, no production.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build as esbuild, stop as esbuildStop } from "esbuild";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../src/credential-bootstrap.mjs";

const execute = promisify(execFile);
const VALUE = "glm-bundle-key-0123456789abcdef-0001";
// Same loader shim the real build gives every bundle.
const BANNER = {
  js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
};

// Build once per file run: testing must never reload the enabled
// development plugin, so the artifact goes to a throwaway dir. The atomic
// probe is bundled into the same dir — its runtime URL import of
// claude-managed.mjs must resolve beside it, exactly as in the package.
const dir = mkdtempSync(join(tmpdir(), "cingcing-credential-bundle-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await execute(process.execPath, ["scripts/build.mjs"], {
  env: { ...process.env, CINGCING_BUILD_DIR: dir },
});
await esbuild({
  entryPoints: ["test/fixtures/plugin-atomic-bundle-entry.mjs"],
  outfile: join(dir, "atomic-probe.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: BANNER,
});
esbuildStop();

// Records the host secrets channel without changing its answers.
function recordSecretSets(f) {
  const sets = [],
    raw = f.host.host.call;
  f.host.host.call = async function (name, args) {
    if (name === "secrets.set") sets.push({ key: args.key, value: args.value });
    return raw.call(this, name, args);
  };
  return sets;
}

// =====================================================================
// 6b. The face works on the BUILT bundle (atomic entry): one journaled
//     host write under the exact launch-read key, byte-equal value,
//     valueless receipt. The composition lives inside the built probe
//     bundle, as the packaged atomic entry's does.
// =====================================================================

test("the built bundle's atomic entry writes the launch credential once", async (t) => {
  const probe = await import(pathToFileURL(join(dir, "atomic-probe.mjs")).href);
  // The plugin also brands the ws-host pair its connectionFactory produced:
  // a pair from any other module copy stops the plugin at startup. The
  // fixture therefore composes its Feishu adapter from the probe bundle's
  // own copy; the domain resolvers stay harness-side (paths only).
  const f = await fixture(t, {
    composition: {
      createOwnerDomainResolver,
      createCredentialBootstrapIssuer,
      createIsolatedFeishuAdapter: probe.createIsolatedFeishuAdapter,
    },
  });
  await f.seed();
  const sets = recordSecretSets(f);
  f.handle = await probe.boot(f.host, {
    namespaceOwnerRoot: join(f.base, "ns"),
    stateDirectory: join(f.base, "state"),
    projectBaseDirectory: f.config.projectBaseDirectory,
    platformEvidence: f.platform,
    migrationEvidence: f.migration,
    freshEvidence: f.fresh,
    connectionFactory: f.config.connectionFactory,
    options: {
      orca: {
        async workspaces() {
          return [];
        },
        async send() {
          f.counts.models++;
          return { status: "turn_started" };
        },
      },
      native: null,
    },
  });
  const live = await f.handle.ready;
  await live.recovery;
  const result = await f.handlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  assert.deepEqual(result, { ok: true, credentialRef: "claude:p:prof1" });
  assert.equal(JSON.stringify(result).includes(VALUE), false);
  assert.equal(f.counts.set, 1);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].key, "claude:p:prof1");
  assert.ok(
    Buffer.from(sets[0].value, "utf8").equals(Buffer.from(VALUE, "utf8")),
  );
  assert.equal(f.values.get("claude:p:prof1"), VALUE);
});

// =====================================================================
// 6b. The face works on the BUILT bundle (ordinary entry): the same
//     write through the plain host secrets channel, once.
// =====================================================================

test("the built bundle's ordinary entry writes through the plain host secrets channel", async (t) => {
  const base = await mkdtemp(
    join(tmpdir(), "cingcing-credential-bundle-ordinary-"),
  );
  t.after(() => rm(base, { recursive: true, force: true }));
  const dispose = () => ({ dispose() {} }),
    panelHandlers = new Map(),
    sets = [];
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.set")
          sets.push({ key: args.key, value: args.value });
        return { ok: true };
      },
    },
    panels: {
      handle(name, fn) {
        panelHandlers.set(name, fn);
        return dispose();
      },
      post() {},
    },
    commands: { register: dispose },
    events: { on: dispose },
  };
  const built = await import(pathToFileURL(join(dir, "main.mjs")).href);
  const instance = await built.activatePlugin(host, {
    stateDirectory: join(base, "state"),
    orca: {
      async workspaces() {
        return [];
      },
      async send() {
        return { status: "turn_started" };
      },
    },
  });
  t.after(() => instance.close());
  await instance.recovery;
  const result = await panelHandlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  assert.deepEqual(result, { ok: true, credentialRef: "claude:p:prof1" });
  assert.equal(JSON.stringify(result).includes(VALUE), false);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].key, "claude:p:prof1");
  assert.ok(
    Buffer.from(sets[0].value, "utf8").equals(Buffer.from(VALUE, "utf8")),
  );
});

// =====================================================================
// 6a. The build emits claude-managed.mjs beside the bundle,
//     byte-identical to src.
// =====================================================================

test("the build emits claude-managed.mjs beside the bundle, byte-identical to src", async () => {
  const emitted = join(dir, "claude-managed.mjs");
  assert.equal(existsSync(emitted), true);
  const sha = (path) =>
    createHash("sha256").update(readFileSync(path)).digest("hex");
  assert.equal(sha(emitted), sha("src/claude-managed.mjs"));
});

// =====================================================================
// 6c. Every runtime neighbor each artifact names by URL exists beside
//     it — the stock build, the owner-pair candidate and the rollback
//     fallback. The full scanned target list goes to stdout for the
//     change record.
// =====================================================================

test("every runtime neighbor each artifact names by URL exists beside it", async (t) => {
  const stage = mkdtempSync(join(tmpdir(), "cingcing-credential-pair-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const candidate = join(stage, "candidate"),
    fallback = join(stage, "fallback");
  cpSync(dir, candidate, { recursive: true });
  cpSync(dir, fallback, { recursive: true });
  const { bundleOwnerPair } = await import(
    "../scripts/release/bundle-owner-pair.mjs"
  );
  await bundleOwnerPair(process.cwd(), {
    stage,
    candidate,
    fallback,
    home: join(stage, "home"),
    hostPid: process.pid,
    runtimeId: "credential-entry-bundle-test",
    managedClaudeRouting: {},
  });
  const { assertBundleNeighbors } = await import(
    "../scripts/release/bundle-neighbors.mjs"
  );
  // The fallback entry names `./v5/main.mjs` on the legacy lineage only
  // (prepare copies the old pair into place for pre-v6 sites), so its
  // absence on a v6 site is declared — and recorded, never silent.
  const scanned = {
    stock: await assertBundleNeighbors(dir, ["main.mjs"]),
    candidate: await assertBundleNeighbors(candidate, ["main.mjs"]),
    fallback: await assertBundleNeighbors(fallback, ["main.mjs"], [
      "v5/main.mjs",
    ]),
  };
  assert.deepEqual(scanned.stock.absentOptional, []);
  assert.deepEqual(scanned.candidate.absentOptional, []);
  assert.deepEqual(scanned.fallback.absentOptional, [
    "main.mjs -> v5/main.mjs",
  ]);
  console.log("bundle neighbor census:", JSON.stringify(scanned));
});
