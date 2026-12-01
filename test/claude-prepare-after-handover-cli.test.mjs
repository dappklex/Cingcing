// The prepare-after-handover CLI case that reaches the P3 site construction —
// which the linked-worktree suite cannot run (its archive gate resolves to the
// production releases). This suite clones HEAD into an independent repository
// (the clone's own `git worktree list` first line is the clone itself, so the
// release archive resolves inside the clone), installs the synthetic host CLI
// as one overlay commit, and runs the CLONE's stage script end to end: prepare
// completes, the P3 site record carries the RE-DERIVED handover (in-effect
// entry included — the production P2 shape has none to copy), and
// record-candidate passes the start gate the verbatim copy used to fail.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  verify as verifySignature,
} from "node:crypto";
import {
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handoverHome, SHIM_STATE_NAME } from "./fixtures/handover-predecessor-home.mjs";
import { ledgerDigest } from "./fixtures/retired-tail-close-helpers.mjs";
import { pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  assertFrozenExecutableMigration,
  pinnedCliStore,
} from "../scripts/release/claude-executable-migration.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

const root = () => fileURLToPath(new URL("..", import.meta.url));
const tempHome = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// An independent clone of HEAD with the synthetic host CLI installed as one
// mechanical overlay commit (the git-clean gate stays true). npm ci, not a
// node_modules symlink: the candidate build walks the real tree boundary.
function cloneWorld(t) {
  const base = tempHome(t, "cingcing-pah-cli-");
  const cloneDir = join(base, "clone");
  const git = (args, env = {}, cwd = cloneDir) => {
    const r = spawnSync("git", args, {
      cwd, encoding: "utf8", env: { ...process.env, ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const cloned = spawnSync("git", ["clone", "--no-hardlinks", root(), cloneDir], {
    cwd: root(), encoding: "utf8", env: process.env,
  });
  assert.equal(cloned.status, 0, cloned.stderr);
  t.after(() => rmSync(cloneDir, { recursive: true, force: true }));
  const ci = spawnSync("npm", ["ci", "--prefer-offline"], {
    cwd: cloneDir, encoding: "utf8", env: process.env,
  });
  assert.equal(ci.status, 0, (ci.stderr ?? "").slice(-2000));
  // The suite runs the CURRENT, not-yet-committed reviewer changes, then folds
  // them plus the synthetic host CLI into the same mechanical overlay commit.
  copyFileSync(
    join(root(), "scripts/stage-owner-pilot.mjs"),
    join(cloneDir, "scripts/stage-owner-pilot.mjs"),
  );
  copyFileSync(
    join(root(), "scripts/release/claude-executable-migration.mjs"),
    join(cloneDir, "scripts/release/claude-executable-migration.mjs"),
  );
  // The shim: host identity and plugin list from the driver-writable state
  // file beside the state directory (hostQuery runs with cwd =
  // dirname(stateDir)); the candidate `snapshot` request is answered with the
  // production P2 panel the switch left (start unavailable, handover in
  // effect), which is what the P3's record-candidate start gate reads.
  const shimPath = join(cloneDir, "scripts", "rehearsal", "orca-handover-status-shim.mjs");
  mkdirSync(join(cloneDir, "scripts", "rehearsal"), { recursive: true });
  writeFileSync(
    shimPath,
    `#!${process.execPath}
import { readFileSync } from "node:fs";
const argv = process.argv.slice(2).filter(
  (a) => a !== "--environment" && a !== "local" && a !== "--json",
);
const state = JSON.parse(
  readFileSync(process.cwd() + "/${SHIM_STATE_NAME}", "utf8"),
);
const out = (result) =>
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
if (argv[0] === "status") {
  out({
    app: { pid: state.hostPid, running: true },
    runtime: { runtimeId: state.runtimeId, appVersion: state.appVersion },
  });
} else if (argv[0] === "plugin" && argv[1] === "list") {
  out({ plugins: state.plugins ?? [] });
} else if (argv[0] === "plugin" && argv[1] === "dev" && argv[3] === "snapshot") {
  out({
    ownerPilotInspection: true,
    ownerPilotStartAvailable: state.startAvailable ?? false,
    ...(state.claudeHandover && { ownerPilotClaudeHandover: state.claudeHandover }),
    worker: { startup: "complete" },
  });
} else {
  process.stdout.write(
    JSON.stringify({ ok: false, requestCode: "shim_unexpected_command", args: argv }) + "\\n",
  );
  process.exit(5);
}
`,
    { mode: 0o755 },
  );
  const helper = join(cloneDir, "scripts", "release", "owner-pilot-site.mjs");
  const before = readFileSync(helper, "utf8");
  const redirected = before.replace(
    'export const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";',
    `export const cli = ${JSON.stringify(shimPath)};`,
  );
  assert.notEqual(redirected, before, "the cli constant was not found");
  writeFileSync(helper, redirected);
  const idxEnv = { GIT_INDEX_FILE: join(base, "index") };
  const commitEnv = {
    GIT_AUTHOR_NAME: "harness", GIT_AUTHOR_EMAIL: "harness@invalid",
    GIT_COMMITTER_NAME: "harness", GIT_COMMITTER_EMAIL: "harness@invalid",
  };
  git(["add", "--all"], idxEnv);
  const overlay = git(
    ["commit-tree", git(["write-tree"], idxEnv).trim(), "-p", git(["rev-parse", "HEAD"]).trim(),
      "-m", "prepare-after-handover CLI harness overlay (synthetic host CLI)"],
    commitEnv,
  ).trim();
  git(["reset", "--hard", overlay]);
  return cloneDir;
}

const runStage = (script, args, env = {}, cwd) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, ...env },
  });
const clean = (s) =>
  (s ?? "").split("\n").filter((l) => !/ExperimentalWarning|trace-warnings/.test(l)).join(" | ");

function verifiedNpmCliEvidence() {
  const root =
    process.env.CINGCING_CLI_EVIDENCE ??
    "/private/tmp/cingcing-1caa85f-release.v2uYfc";
  const metadataPath = join(root, "npm-public-2.1.81.json");
  const keysPath = join(root, "npm-public-keys.json");
  if (!existsSync(metadataPath) || !existsSync(keysPath)) return null;
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const keys = JSON.parse(readFileSync(keysPath, "utf8"));
  const signature = metadata.dist?.signatures?.[0];
  const key = keys.keys?.find((value) => value.keyid === signature?.keyid);
  assert.ok(signature && key, "the npm 2.1.81 registry signature/key is missing");
  const message = `${metadata._id}:${metadata.dist.integrity}`;
  assert.equal(
    verifySignature(
      "sha256",
      Buffer.from(message),
      createPublicKey({
        key: Buffer.from(key.key, "base64"),
        format: "der",
        type: "spki",
      }),
      Buffer.from(signature.sig, "base64"),
    ),
    true,
    "the npm 2.1.81 registry signature did not verify",
  );
  const tarball = join(root, "qualified-cli/anthropic-ai-claude-code-2.1.81.tgz");
  assert.ok(existsSync(tarball), "the qualified npm tarball is missing");
  const bytes = readFileSync(tarball);
  assert.equal(
    createHash("sha512").update(bytes).digest("base64"),
    metadata.dist.integrity.slice("sha512-".length),
    "the qualified tarball does not match its signed npm integrity",
  );
  return { root, metadata, store: pinnedCliStore(join(
    root,
    "version-store/2.1.81/node_modules/@anthropic-ai/claude-code/cli.js",
  )) };
}

test("R1e the P3 site record re-derives the handover from the current Core; the successor start gate passes without an injected inEffect", (t) => {
  const cloneDir = cloneWorld(t);
  const stageScript = join(cloneDir, "scripts", "stage-owner-pilot.mjs");
  const { home, stateDir, stage, id, digestBefore } = handoverHome(t);
  // The production P2 panel: the writer reports start unavailable and the
  // handover Core fixed — decidedAt/notBefore from the switched Core record.
  const state = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
  const entry = state.ownerPilotClaudeHandover.handovers[0];
  const shimStateFile = join(home, ".local", "share", SHIM_STATE_NAME);
  const shimState = JSON.parse(readFileSync(shimStateFile, "utf8"));
  shimState.startAvailable = false;
  shimState.claudeHandover = { projectId: id.project, decidedAt: entry.decidedAt, notBefore: entry.notBefore };
  writeFileSync(shimStateFile, JSON.stringify(shimState));

  const newStage = join(cloneDir, ".superpowers", "releases", "pah-r1e");
  mkdirSync(join(newStage, ".."), { recursive: true });
  const env = { HOME: home };
  const inspect = runStage(stageScript, ["inspect-handover-predecessor", newStage], env, cloneDir);
  assert.equal(inspect.status, 0, clean(inspect.stderr));
  const digest = JSON.parse(inspect.stdout.trim()).digest;
  const prepared = runStage(
    stageScript, ["prepare-after-handover", newStage, "--confirm", digest], env, cloneDir,
  );
  assert.equal(prepared.status, 0, "prepare must complete in the clone: " + clean(prepared.stderr));

  // D6/M17: the digest is compared verbatim, never case-normalized. An
  // uppercased copy of the very same inspect digest passes the usage gate
  // (64 hex, either case) and refuses at the strict compare with the
  // evidence-drift message, writing nothing.
  const upperStage = join(cloneDir, ".superpowers", "releases", "pah-r1e-upper");
  const upper = runStage(
    stageScript, ["prepare-after-handover", upperStage, "--confirm", digest.toUpperCase()], env, cloneDir,
  );
  assert.notEqual(upper.status, 0);
  assert.doesNotMatch(upper.stderr, /Usage: stage-owner-pilot/, "the uppercase digest must pass the usage gate");
  assert.match(upper.stderr, /evidence changed since inspect/);
  assert.ok(!existsSync(upperStage), "the refused uppercase prepare wrote nothing");

  // The P3 site record: the re-derived decided form, never the P2's verbatim
  // production shape (which carries no inEffect).
  const p3 = JSON.parse(readFileSync(join(newStage, "site.json"), "utf8"));
  const p2 = JSON.parse(readFileSync(join(stage, "site.json"), "utf8"));
  assert.equal(Object.hasOwn(p2.managedClaudeHandover, "inEffect"), false, "fixture sanity: the P2 shape has no inEffect");
  assert.notDeepEqual(p3.managedClaudeHandover, p2.managedClaudeHandover);
  assert.deepEqual(
    Object.keys(p3.managedClaudeHandover),
    ["version", "projectId", "anchorDigest", "activationsDigest", "settlement", "inEffect"],
  );
  assert.equal(p3.managedClaudeHandover.projectId, id.project);
  assert.equal(p3.managedClaudeHandover.anchorDigest, p2.managedClaudeHandover.anchorDigest);
  assert.equal(p3.managedClaudeHandover.activationsDigest, p2.managedClaudeHandover.activationsDigest);
  assert.deepEqual(
    p3.managedClaudeHandover.settlement,
    pilotSettlement({ ledgerFile: join(stateDir, "conversations.sqlite"), state, projectId: id.project }).facts,
  );
  assert.deepEqual(p3.managedClaudeHandover.inEffect, { decidedAt: entry.decidedAt, notBefore: entry.notBefore });
  // The P3 stage has no switched receipt of its own yet — the start gate runs
  // on the site record's in-effect entry alone.
  assert.ok(!existsSync(join(newStage, "claude-handover-switched.json")));

  // The archive step's effect (P3's record-candidate runs after it, as in the
  // rehearsal's step order): the P2 candidate is renamed into its stage's
  // retired-pilot-root, which assertRetired requires to be the old root by
  // identity.
  renameSync(join(stage, "candidate"), join(stage, "retired-pilot-root"));
  const record = runStage(stageScript, ["record-candidate", newStage], env, cloneDir);
  assert.notEqual(record.status, 0, "the synthetic record-candidate cannot fully complete against the shim writer");
  assert.doesNotMatch(
    record.stderr,
    /pilot start is unavailable/,
    "the successor start gate must pass on the re-derived handover (refused later: " + clean(record.stderr) + ")",
  );
  assert.equal(
    ledgerDigest(join(stateDir, "conversations.sqlite")),
    digestBefore,
    "the pilot ledger is untouched",
  );
});

test(
  "R2 the formal prepare and verify carry the signed pinned executable migration; verify re-checks its binding before the host gate",
  { timeout: 240000 },
  (t) => {
    const evidence = verifiedNpmCliEvidence();
    if (!evidence) return t.skip("the reviewed npm 2.1.81 evidence is unavailable");
    const cloneDir = cloneWorld(t);
    const stageScript = join(cloneDir, "scripts", "stage-owner-pilot.mjs");
    const { home, stateDir, stage } = handoverHome(t);
    const predecessorFile = join(stage, "site.json");
    const predecessorSite = JSON.parse(readFileSync(predecessorFile, "utf8"));
    const state = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    state.projects[0].workspacePath = home;
    writeFileSync(join(stateDir, "state.json"), JSON.stringify(state));
    predecessorSite.claudeLedgerId = identity(
      join(stateDir, "managed-claude.sqlite"),
    );
    predecessorSite.managedClaudeRouting = {
      projects: [{
        projectId: predecessorSite.projectId,
        ownerId: predecessorSite.ownerPilotSettlementSite.ownerId,
        appId: state.ownerPilotLedger.appId,
        chatId: predecessorSite.ownerPilotSettlementSite.chatId,
        handoff: predecessorSite.managedClaudeHandover,
      }],
      profile: {
        id: "claude-live-glm-5.4",
        provider: "claude",
        mode: "live",
        executable: "/opt/homebrew/bin/claude",
        model: "glm-5.4",
        contractVersion: "claude-dm-v1",
        contract:
          "You answer the project owner's current Feishu message using only this conversation.",
        endpoint: "https://open.bigmodel.cn/api/anthropic",
      },
    };
    writeFileSync(predecessorFile, JSON.stringify(predecessorSite));
    const entry = state.ownerPilotClaudeHandover.handovers[0];
    const shimStateFile = join(home, ".local", "share", SHIM_STATE_NAME);
    const shimState = JSON.parse(readFileSync(shimStateFile, "utf8"));
    shimState.startAvailable = false;
    shimState.claudeHandover = {
      projectId: state.ownerPilotLedger.projectId,
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
    };
    writeFileSync(shimStateFile, JSON.stringify(shimState));
    const successor = join(cloneDir, ".superpowers", "releases", "pah-r2-migration");
    mkdirSync(join(successor, ".."), { recursive: true });
    const env = { HOME: home };
    const inspected = runStage(
      stageScript,
      ["inspect-handover-predecessor", successor],
      env,
      cloneDir,
    );
    assert.equal(inspected.status, 0, clean(inspected.stderr));
    const digest = JSON.parse(inspected.stdout.trim()).digest;
    const reviewFile = join(home, "claude-executable-migration-review.json");
    const proof = {
      version: 1,
      kind: "claude-executable-migration",
      predecessorStage: stage,
      successorStage: successor,
      predecessorSiteSha256: sha(readFileSync(join(stage, "site.json"))),
      executable:
        join(evidence.root, "version-store/2.1.81/node_modules/@anthropic-ai/claude-code/cli.js"),
      entrySha256: evidence.store.entrySha256,
      cliTreeSha256: evidence.store.treeSha256,
      cliVersion: "2.1.81",
      packageIntegrity: evidence.store.packageIntegrity,
    };
    writeFileSync(reviewFile, JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
    const reviewSha = sha(readFileSync(reviewFile));
    const prepared = runStage(
      stageScript,
      [
        "prepare-after-handover",
        successor,
        "--confirm",
        digest,
        "--claude-executable-migration",
        reviewFile,
        "--claude-executable-migration-sha256",
        reviewSha,
      ],
      env,
      cloneDir,
    );
    assert.equal(prepared.status, 0, clean(prepared.stderr));
    const siteFile = join(successor, "site.json");
    const successorSite = JSON.parse(readFileSync(siteFile, "utf8"));
    assert.deepEqual(
      {
        ...successorSite.managedClaudeRouting.profile,
        executable: predecessorSite.managedClaudeRouting.profile.executable,
      },
      predecessorSite.managedClaudeRouting.profile,
    );
    assert.equal(
      successorSite.managedClaudeRouting.profile.executable,
      proof.executable,
    );
    assert.deepEqual(
      successorSite.managedClaudeRouting.projects,
      predecessorSite.managedClaudeRouting.projects,
    );
    assert.equal(
      successorSite.managedClaudeMigration.packageIntegrity,
      proof.packageIntegrity,
    );
    assert.equal(
      successorSite.managedClaudeMigration.sessionIdentity.capabilityVersion,
      "claude-2.1.81-stream-json-v1",
    );
    assert.equal(
      assertFrozenExecutableMigration(successorSite, {
        state: JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")),
      }).executable,
      proof.executable,
    );

    // Mutating only the frozen workspace binding is caught by the FORMAL
    // `verify` action before any host or writer observation.
    const original = readFileSync(siteFile);
    const drifted = JSON.parse(original);
    drifted.managedClaudeMigration.workspacePath = join(home, "not-the-workspace");
    writeFileSync(siteFile, JSON.stringify(drifted));
    const refused = runStage(stageScript, ["verify", successor], env, cloneDir);
    assert.notEqual(refused.status, 0);
    assert.match(clean(refused.stderr), /differs from the prepared site or review/);
    const refusedSeal = runStage(stageScript, [
      "seal", successor, "--stable-administrator-inputs", "--no-independent-config-server",
    ], env, cloneDir);
    assert.notEqual(refusedSeal.status, 0);
    assert.match(clean(refusedSeal.stderr), /differs from the prepared site or review/);
    assert.equal(existsSync(join(successor, "stopped-backup")), false);
    writeFileSync(siteFile, original);

    const verified = runStage(stageScript, ["verify", successor], env, cloneDir);
    assert.doesNotMatch(
      clean(verified.stderr),
      /Executable migration|frozen executable migration|pinned CLI|workspace binding changed|session identity changed/,
      "formal verify must pass the executable-migration gate: " + clean(verified.stderr),
    );
  },
);
