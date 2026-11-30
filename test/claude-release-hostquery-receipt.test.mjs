// hostQuery's receipt surface (scripts/release/owner-pilot-site.mjs). Before
// the wrapper, a host CLI child that exited nonzero surfaced as a raw
// execFileSync throw: the first line was only "Command failed: …" and the
// refusal code was buried in the dumped stdout receipt. The wrapper parses
// the receipt out of the child's stdout and raises it in the first line —
// "Original host receipt unavailable: <requestCode|error.code> (exit N)" —
// with the receipt verbatim beneath it and the original error as `cause`;
// stdout that parses to no receipt object rethrows the original error
// untouched, and the pre-existing exit-0-with-ok-false need() path is
// unchanged. Red-first: the boundary case failed before the fix.
//
// The test runs against a detached temp-commit worktree of this tree whose
// only change is a disclosed overlay: the module's `cli` constant is
// redirected to a fixture script that prints a requested receipt on stdout
// and exits nonzero. No production path, host or real CLI is involved.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = () => fileURLToPath(new URL("..", import.meta.url));

function worktreeWithFakeCli(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-hq-worktree-")));
  const wt = join(base, "wt");
  const git = (args, env = {}) => {
    const r = spawnSync("git", args, {
      cwd: root(),
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Snapshot the working tree as it stands into a dangling temp commit (via
  // a temporary index — no branch, ref or working-file changes here) and
  // check it out detached: the module under test is the exact code under
  // test. The temp commit object is left unreachable; harmless.
  const idxEnv = { GIT_INDEX_FILE: join(base, "index") };
  git(["add", "--all"], idxEnv);
  const temp = git(
    [
      "commit-tree",
      git(["write-tree"], idxEnv).trim(),
      "-p",
      git(["rev-parse", "HEAD"]).trim(),
      "-m",
      "hostQuery receipt harness",
    ],
    {
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@invalid",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@invalid",
    },
  ).trim();
  git(["worktree", "add", "--detach", wt, temp]);
  t.after(() => {
    try {
      spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: root(), stdio: "ignore" });
    } catch {}
    rmSync(base, { recursive: true, force: true });
  });

  // The fixture CLI: prints the requested receipt on stdout, exits nonzero
  // for the refusal cases. Shebang is this test's own node — hostQuery's
  // child PATH is /usr/bin:/bin:…, where `env node` would not resolve.
  const fakeCli = join(wt, "scripts", "rehearsal", "hostquery-fake-cli.mjs");
  mkdirSync(join(wt, "scripts", "rehearsal"), { recursive: true });
  writeFileSync(
    fakeCli,
    "#!" +
      process.execPath +
      `
// hostQuery receipt fixture (test-only): prints the requested receipt and
// exits nonzero, standing in for a host CLI whose transaction was refused.
const testCase = process.argv[2];
const receipts = {
  "boundary-exit5": {
    id: "local",
    ok: false,
    error: { code: "rehearsal_boundary_probe", message: "refused at the boundary" },
    data: { request: "probe" },
  },
  "ok-false-exit0": { id: "local", ok: false, requestCode: "REQ_CODE_X" },
  "both-codes-exit6": {
    id: "local",
    ok: false,
    requestCode: "REQ_1",
    error: { code: "ERR_2", message: "secondary code present" },
  },
};
// stdout values that parse to a JSON NON-receipt value — or to nothing at
// all. The wrapper must treat all of these as "no receipt object".
const nonReceipt = {
  "null-exit5": "null",
  "number-exit5": "42",
  "jsonstring-exit5": JSON.stringify("plain string"),
  "empty-exit5": "",
  "array-exit5": "[1,2]",
};
if (testCase === "ok")
  process.stdout.write(JSON.stringify({ id: "local", ok: true, result: { probe: "fine" } }));
else if (testCase === "garbage-exit7") process.stdout.write("not json at all");
else if (nonReceipt[testCase] !== undefined) process.stdout.write(nonReceipt[testCase]);
else if (receipts[testCase]) process.stdout.write(JSON.stringify(receipts[testCase]));
const exits = { ok: 0, "ok-false-exit0": 0, "garbage-exit7": 7, "both-codes-exit6": 6 };
process.exit(exits[testCase] ?? 5);
`,
  );
  chmodSync(fakeCli, 0o755);

  // Disclosed overlay: redirect ONLY the module's cli constant to the fixture.
  const siteModule = join(wt, "scripts", "release", "owner-pilot-site.mjs");
  const originalConst =
    'export const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";';
  let src = readFileSync(siteModule, "utf8");
  assert.equal(src.split(originalConst).length, 2, "exactly one cli const to redirect");
  writeFileSync(siteModule, src.replace(originalConst, `export const cli = ${JSON.stringify(fakeCli)};`));
  return { siteModule, fakeCli, specDir: join(base, "spec-home") };
}

test("hostQuery raises a nonzero child's receipt code in the first line with the receipt verbatim; unparseable stdout rethrows; exit-0 ok:false unchanged", async (t) => {
  const { siteModule, fakeCli, specDir } = worktreeWithFakeCli(t);
  const { hostQuery } = await import(pathToFileURL(siteModule).href);
  mkdirSync(specDir, { recursive: true });
  const spec = { stateDir: join(specDir, "state"), home: specDir };

  // The green expectation of this test was RED before the fix: the thrown
  // message began with "Command failed: …" and carried no code in the first
  // line. Now: code + exit in the first line, receipt verbatim beneath,
  // original error preserved as cause.
  assert.throws(
    () => hostQuery(spec, ["boundary-exit5"]),
    (error) =>
      error.message.startsWith(
        "Original host receipt unavailable: rehearsal_boundary_probe (exit 5)",
      ) &&
      error.message.includes('"code":"rehearsal_boundary_probe"') &&
      error.message.includes('"message":"refused at the boundary"') &&
      error.cause instanceof Error &&
      /Command failed/.test(error.cause.message),
    "nonzero exit with a parseable receipt wraps it",
  );

  // Unparseable stdout: the original execFileSync error is rethrown as-is —
  // the wrapper must not mask a non-receipt failure.
  assert.throws(
    () => hostQuery(spec, ["garbage-exit7"]),
    (error) =>
      error.message.startsWith("Command failed:") &&
      !error.message.includes("Original host receipt unavailable"),
    "no receipt object in stdout → raw rethrow",
  );

  // A receipt carrying BOTH codes: the first line takes requestCode (wrapper
  // order requestCode ?? error?.code), the receipt stays verbatim beneath,
  // and cause keeps the exact child stdout and exit status.
  const bothReceipt = JSON.stringify({
    id: "local",
    ok: false,
    requestCode: "REQ_1",
    error: { code: "ERR_2", message: "secondary code present" },
  });
  assert.throws(
    () => hostQuery(spec, ["both-codes-exit6"]),
    (error) =>
      error.message.startsWith("Original host receipt unavailable: REQ_1 (exit 6)") &&
      error.message.endsWith(bothReceipt) &&
      error.cause instanceof Error &&
      error.cause.stdout === bothReceipt &&
      error.cause.status === 6,
    "requestCode outranks error.code; receipt verbatim; cause keeps the child stdout",
  );

  // stdout that parses to a JSON NON-object — null, a number, a JSON string,
  // or nothing at all — is no receipt object either: the original
  // execFileSync error surfaces untouched.
  for (const name of ["null-exit5", "number-exit5", "jsonstring-exit5", "empty-exit5"]) {
    assert.throws(
      () => hostQuery(spec, [name]),
      (error) =>
        error.message.startsWith("Command failed:") &&
        !error.message.includes("Original host receipt unavailable"),
      `non-object stdout (${name}) → raw rethrow`,
    );
  }

  // Recorded divergence, pinned as current behaviour: a JSON ARRAY is
  // typeof "object", so the wrapper's receipt guard wraps it with the
  // fallback code "unknown" — the module comment's "no receipt object" does
  // not cover arrays. If a later change makes arrays rethrow, this assertion
  // fails on purpose and this comment gets revisited with it.
  assert.throws(
    () => hostQuery(spec, ["array-exit5"]),
    (error) =>
      error.message.startsWith("Original host receipt unavailable: unknown (exit 5)"),
    "JSON array (typeof object) currently takes the wrap path with the fallback code",
  );

  // The pre-existing exit-0-with-ok-false path keeps its exact message.
  assert.throws(
    () => hostQuery(spec, ["ok-false-exit0"]),
    (error) => error.message === "Original host receipt unavailable: REQ_CODE_X",
    "exit 0 with ok:false keeps the requestCode need() path",
  );

  // The green path is untouched.
  assert.deepEqual(hostQuery(spec, ["ok"]), { probe: "fine" });
});
