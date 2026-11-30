import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execute = promisify(execFile);
const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const installer = new URL("../scripts/install.mjs", import.meta.url);
async function run(args = [], options = {}) {
  const { runInstaller } = await import(installer);
  const calls = [];
  const output = [];
  const result = await runInstaller(args, {
    nodeVersion: "22.0.0",
    env: {},
    platform: "darwin",
    log: (s) => output.push(s),
    run: async (command, argv, config) => {
      calls.push({ command, argv, config });
      if (options.failAt === calls.length) {
        const error = new Error("subprocess failed");
        Object.assign(error, {
          code: options.code ?? 1,
          stdout: options.stdout ?? "",
          stderr: "fixture refusal",
        });
        throw error;
      }
      return {
        stdout:
          argv[0] === "--version"
            ? command === "npm"
              ? "10.0.0"
              : (options.orcaVersion ?? "1.4.255")
            : "{}",
        stderr: "",
      };
    },
    ...options,
  });
  return { result, calls, output };
}

test("dry run and help execute nothing and do not create staging from another cwd", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-install-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const flag of ["--dry-run", "--help"]) {
    const { stdout } = await execute(
      process.execPath,
      [fileURLToPath(installer), flag],
      { cwd: dir, env: { ...process.env, ORCA_CLI_COMMAND: "/missing/orca" } },
    );
    assert.match(stdout, /install|安装/);
  }
  assert.deepEqual(await readdir(dir), []);
  const result = await run(["--dry-run"]);
  assert.equal(result.result, 0);
  assert.equal(result.calls.length, 0);
});

test("installation uses source cwd, independent staging, argv approval and local routing", async () => {
  const approval = "fingerprint with spaces;$(never-shell)";
  const { calls, result } = await run(["--approve", approval], {
    env: { ORCA_CLI_COMMAND: "/Applications/Orca CLI/orca" },
  });
  assert.equal(result, 0);
  assert.deepEqual(
    calls.map((x) => x.argv.slice(0, 2)),
    [
      ["--version"],
      ["--version"],
      ["ci"],
      ["run", "check"],
      ["test"],
      ["run", "build"],
      ["plugin", "validate"],
      ["plugin", "install"],
    ],
  );
  const stage = join(root, "dist/install/cingcing");
  assert.deepEqual(calls.at(-1).argv, [
    "plugin",
    "install",
    stage,
    "--environment",
    "local",
    "--json",
    "--approve",
    approval,
  ]);
  assert.deepEqual(calls.at(-2).argv, ["plugin", "validate", stage, "--json"]);
  assert.equal(calls.at(-1).command, "/Applications/Orca CLI/orca");
  assert.equal(calls[5].config.env.CINGCING_BUILD_DIR, stage);
  for (const call of calls) {
    assert.equal(call.config.cwd, root);
    assert.equal(call.config.shell, false);
    assert.ok(call.config.timeout > 0);
  }
});

test("prepare only validates without installing or forwarding approval", async () => {
  const { calls, result } = await run(["--prepare-only"]);
  assert.equal(result, 0);
  assert.deepEqual(calls.at(-1).argv.slice(0, 2), ["plugin", "validate"]);
  assert.equal(calls.length, 7);
});

test("every failed step short circuits and preserves consent exit 3 without extracting approval", async () => {
  for (let failAt = 1; failAt <= 8; failAt++) {
    const { result, calls, output } = await run([], {
      failAt,
      code: 3,
      stdout: '{"approvalFingerprint":"do-not-extract"}',
    });
    assert.equal(result, 3);
    assert.equal(calls.length, failAt);
    assert.equal(
      calls.some((c) => c.argv.includes("--approve")),
      false,
    );
    assert.match(output.join("\n"), /do-not-extract/);
    assert.match(output.join("\n"), /--approve/);
  }
});

test("versions are checked before npm ci and prereleases below minimum are rejected", async () => {
  for (const nodeVersion of ["20.19.0", "invalid"]) {
    const result = await run([], { nodeVersion });
    assert.equal(result.result, 1);
    assert.equal(result.calls.length, 0);
  }
  for (const orcaVersion of ["1.4.247", "1.4.248-beta.1", "unknown"]) {
    const result = await run([], { orcaVersion });
    assert.equal(result.result, 1);
    assert.equal(result.calls.length, 2);
  }
  assert.equal((await run([], { orcaVersion: "1.4.248" })).result, 0);
});

test("selected Orca binary never falls back and development override takes precedence over platform", async () => {
  for (const [env, platform, want] of [
    [{ ORCA_DEV_REPO_ROOT: "/dev/orca" }, "linux", "orca-dev"],
    [{}, "linux", "orca-ide"],
    [{}, "darwin", "orca"],
  ]) {
    const result = await run([], { env, platform, failAt: 2 });
    assert.equal(result.calls.at(-1).command, want);
    assert.equal(result.calls.length, 2);
  }
});

test("malformed and conflicting options are rejected before any execution", async () => {
  for (const args of [
    ["--unknown"],
    ["--approve"],
    ["--approve", ""],
    ["--approve", "--dry-run"],
    ["--prepare-only", "--approve", "value"],
    ["--help", "--prepare-only"],
    ["--dry-run", "--prepare-only"],
    ["--dry-run", "--dry-run"],
  ]) {
    const { result, calls } = await run(args);
    assert.equal(result, 1, JSON.stringify(args));
    assert.equal(calls.length, 0);
  }
});

test("real CLI subprocess preserves exit 3 and literal approval through paths containing spaces", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing fake cli "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(dir, "fake orca");
  const trace = join(dir, "trace.jsonl");
  const script = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.CINGCING_TEST_TRACE, JSON.stringify({file:process.argv[1], args, cwd:process.cwd(), stage:process.env.CINGCING_BUILD_DIR})+'\\n');
if (args[0]==='--version') console.log('1.4.255');
if (args[0]==='plugin' && args[1]==='install') { console.log('{"approvalFingerprint":"ignored-value"}'); process.exitCode=3; }
`;
  await writeFile(fake, script, { mode: 0o755 });
  await writeFile(join(dir, "npm"), script, { mode: 0o755 });
  const approval = "reviewed fingerprint;$(literal)";
  await assert.rejects(
    execute(
      process.execPath,
      [fileURLToPath(installer), "--approve", approval],
      {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          ORCA_CLI_COMMAND: fake,
          CINGCING_TEST_TRACE: trace,
        },
      },
    ),
    (error) => {
      assert.equal(error.code, 3);
      assert.match(error.stdout, /ignored-value/);
      return true;
    },
  );
  const calls = (await readFile(trace, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(calls.length, 8);
  assert.deepEqual(calls.at(-1).args, [
    "plugin",
    "install",
    join(root, "dist/install/cingcing"),
    "--environment",
    "local",
    "--json",
    "--approve",
    approval,
  ]);
  assert.equal(calls.at(-1).file, fake);
  for (const call of calls) assert.equal(call.cwd, root);
  assert.equal(calls[5].stage, join(root, "dist/install/cingcing"));
});

test("timeouts report uncertain result and never retry", async () => {
  let count = 0;
  const output = [];
  const { result } = await run([], {
    log: (s) => output.push(s),
    run: async () => {
      count++;
      throw Object.assign(new Error("timed out"), {
        code: 3,
        killed: true,
        signal: "SIGTERM",
      });
    },
  });
  assert.equal(result, 1);
  assert.equal(count, 1);
  assert.match(output.join("\n"), /不明确/);
  assert.doesNotMatch(output.join("\n"), /Orca 要求人工审阅授权/);
});
