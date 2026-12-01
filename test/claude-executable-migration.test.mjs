// The reviewed single-field executable migration: every refusal the releaser
// raises for the reviewed request, the pinned version store, and the frozen
// record's verify-side re-check. Offline: synthetic stores and injected
// version probes; one case runs the real probe shape against a real child.
import assert from "node:assert/strict";
import test from "node:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertFrozenExecutableMigration,
  claudeExecutableMigration,
  executableMigrationReviewKeys,
  pinnedCliStore,
  readClaudeExecutableMigration,
  readFrozenExecutableReleasePin,
  realCliVersionOf,
} from "../scripts/release/claude-executable-migration.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

const tempDir = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A pinned version store: the npm layout — package.json, node_modules with
// the CLI entry and one dependency — and the per-file digest pin beside them.
function makeStore(t, { version = "2.1.81", root: forcedRoot } = {}) {
  const root = forcedRoot ?? tempDir(t, "cingcing-cem-store-");
  const entry = join(root, "node_modules/@anthropic-ai/claude-code/cli.js");
  mkdirSync(join(root, "node_modules/@anthropic-ai/claude-code"), { recursive: true });
  mkdirSync(join(root, "node_modules/@img/sharp/lib"), { recursive: true });
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  symlinkSync(
    "../@anthropic-ai/claude-code/cli.js",
    join(root, "node_modules/.bin/claude"),
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "store",
      private: true,
      dependencies: { "@anthropic-ai/claude-code": version },
    }),
  );
  writeFileSync(
    join(root, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { "@anthropic-ai/claude-code": version } },
        "node_modules/@anthropic-ai/claude-code": {
          version,
          resolved: `https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-${version}.tgz`,
          integrity:
            "sha512-CyQmbrsCccqx7kNgg7/4+L9GcUG6VaTZYtB51zPHy85z1VvbPrnRP+jFP4seyR9L/c3XHSDU1LVHzKKyd1IcGQ==",
        },
      },
    }),
  );
  writeFileSync(
    entry,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(version + " (Claude Code)")} + "\\n");\n`,
  );
  writeFileSync(join(root, "node_modules/@img/sharp/lib/index.js"), "export default 1;\n");
  const files = [
    "package.json",
    "package-lock.json",
    "node_modules/@anthropic-ai/claude-code/cli.js",
    "node_modules/@img/sharp/lib/index.js",
  ];
  const tree = Object.fromEntries(
    files.map((name) => [name, sha(readFileSync(join(root, name)))]),
  );
  writeFileSync(join(root, "cli-tree.json"), JSON.stringify(tree, null, 2) + "\n");
  chmodSync(entry, 0o755);
  return { root, entry, treeSha256: sha(readFileSync(join(root, "cli-tree.json"))) };
}

const anchor = { projectId: "p", ownerId: "owner", appId: "app", chatId: "oc_dm" };
const proposalProfile = (executable) => ({
  id: "claude-live-glm-5.4",
  provider: "claude",
  mode: "live",
  executable,
  model: "glm-5.4",
  contractVersion: "claude-dm-v1",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
  endpoint: "https://open.bigmodel.cn/api/anthropic",
});
const makeState = (t) => {
  const workspace = tempDir(t, "cingcing-cem-ws-");
  return {
    ownerPilotLedger: anchor,
    projects: [
      {
        id: anchor.projectId,
        status: "active",
        ownerId: anchor.ownerId,
        appId: anchor.appId,
        workspacePath: workspace,
      },
    ],
  };
};
const makePredecessorSite = (t, { executable = "/opt/homebrew/bin/claude", stage } = {}) => ({
  stage: stage ?? tempDir(t, "cingcing-cem-pred-"),
  claudeLedgerId: "ledger/identity/1",
  managedClaudeRouting: {
    projects: [
      {
        projectId: anchor.projectId,
        ownerId: anchor.ownerId,
        appId: anchor.appId,
        chatId: anchor.chatId,
        handoff: { version: 1, anchorDigest: "a".repeat(64), activationsDigest: "b".repeat(64) },
      },
    ],
    profile: proposalProfile(executable),
  },
});

// The reviewed request for a migration into `store`, hashed the way the
// operator's reviewed SHA-256 names the file bytes.
function makeReview({ store, predecessorSite, successorStage, executable, overrides = {} }) {
  const proof = {
    version: 1,
    kind: "claude-executable-migration",
    predecessorStage: predecessorSite.stage,
    successorStage,
    predecessorSiteSha256: sha(JSON.stringify(predecessorSite)),
    executable: executable ?? store.entry,
    entrySha256: sha(readFileSync(store.entry)),
    cliTreeSha256: store.treeSha256,
    cliVersion: "2.1.81",
    packageIntegrity:
      "sha512-CyQmbrsCccqx7kNgg7/4+L9GcUG6VaTZYtB51zPHy85z1VvbPrnRP+jFP4seyR9L/c3XHSDU1LVHzKKyd1IcGQ==",
    ...overrides,
  };
  const json = JSON.stringify(proof, null, 2) + "\n";
  return { proof, review: { json, sha256: sha(json) } };
}

const probe = (version) => () => version + " (Claude Code)";

test("the reviewed request parses whole, binds its scope, and refuses everything else", (t) => {
  const store = makeStore(t);
  const predecessorSite = makePredecessorSite(t);
  const successorStage = tempDir(t, "cingcing-cem-succ-");
  const { review } = makeReview({ store, predecessorSite, successorStage });
  const parsed = readClaudeExecutableMigration(review, { successorStage });
  assert.equal(parsed.version, 1);
  assert.equal(parsed.kind, "claude-executable-migration");
  assert.equal(parsed.executable, store.entry);
  assert.deepEqual(Object.keys(parsed).sort(), [...executableMigrationReviewKeys].sort());

  const refused = (change, message) => {
    const { review: altered } = makeReview({
      store,
      predecessorSite,
      successorStage,
      overrides: change.proof ?? {},
    });
    const bytes = JSON.stringify(
      { ...JSON.parse(altered.json), ...change.fields },
      null,
      2,
    ) + "\n";
    assert.throws(
      () => readClaudeExecutableMigration({ json: bytes, sha256: sha(bytes) }, { successorStage }),
      message,
    );
  };
  // The reviewed hash is the file bytes': any other hash refuses.
  assert.throws(
    () => readClaudeExecutableMigration({ json: review.json, sha256: "f".repeat(64) }),
    /Missing or changed approved executable migration review/,
  );
  // Extra or missing keys, a foreign kind or version, a relative path, a
  // foreign CLI version, a bad digest, and a foreign successor scope refuse.
  refused({ fields: { extra: 1 } }, /review does not match/);
  refused({ fields: { entrySha256: undefined } }, /review does not match/);
  refused({ proof: { kind: "claude-profile" } }, /review does not match/);
  refused({ proof: { version: 2 } }, /review does not match/);
  refused({ proof: { executable: "node_modules/@anthropic-ai/claude-code/cli.js" } }, /review does not match/);
  refused({ proof: { cliVersion: "2.1.333" } }, /review does not match/);
  refused({ proof: { packageIntegrity: "sha512-invalid" } }, /review does not match/);
  refused({ proof: { successorStage: tempDir(t, "cingcing-cem-other-") } }, /review does not match/);
  refused({ proof: { entrySha256: "zz" } }, /review does not match/);
});

test("the pinned store is discovered from the entry and refuses dependency, path or shape drift", (t) => {
  const store = makeStore(t);
  // Discovery walks up from any file inside node_modules to the store root.
  const pinned = pinnedCliStore(join(store.root, "node_modules/@img/sharp/lib/index.js"));
  assert.equal(pinned.root, store.root);
  assert.equal(pinned.files, 4);
  assert.equal(pinned.treeSha256, store.treeSha256);
  pinnedCliStore(store.entry);

  // A changed byte anywhere in the tree refuses.
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 2;\n");
  assert.throws(() => pinnedCliStore(store.entry), /drifted from the reviewed cli-tree\.json/);
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 1;\n");
  // So does an extra file, a missing file, an entry outside node_modules,
  // a broken pin, and a plain directory with no store at all.
  writeFileSync(join(store.root, "node_modules/@img/sharp/extra.js"), "1");
  assert.throws(() => pinnedCliStore(store.entry), /drifted from the reviewed cli-tree\.json/);
  rmSync(join(store.root, "node_modules/@img/sharp/extra.js"));
  symlinkSync(
    join(store.root, "node_modules/@img/sharp/lib/index.js"),
    join(store.root, "node_modules/@img/sharp/link.js"),
  );
  assert.throws(() => pinnedCliStore(store.entry), /symlink or special entry/);
  rmSync(join(store.root, "node_modules/@img/sharp/link.js"));
  rmSync(join(store.root, "node_modules/@img/sharp/lib/index.js"));
  assert.throws(() => pinnedCliStore(store.entry), /drifted from the reviewed cli-tree\.json/);
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 1;\n");
  const bare = tempDir(t, "cingcing-cem-bare-");
  mkdirSync(join(bare, "bin"), { recursive: true });
  writeFileSync(join(bare, "bin", "claude"), "#!/bin/sh\n");
  assert.throws(
    () => pinnedCliStore(join(bare, "bin", "claude")),
    /No pinned CLI version store found/,
  );
  const loose = tempDir(t, "cingcing-cem-loose-");
  const broken = makeStore(t, { root: loose });
  writeFileSync(join(broken.root, "cli-tree.json"), "{not json");
  assert.throws(
    () => pinnedCliStore(broken.entry),
    /not valid JSON/,
  );
  const shallow = tempDir(t, "cingcing-cem-shallow-");
  const shallowStore = makeStore(t, { root: shallow });
  const outside = join(shallowStore.root, "cli.js");
  writeFileSync(outside, readFileSync(shallowStore.entry));
  chmodSync(outside, 0o755);
  assert.throws(
    () => pinnedCliStore(outside),
    /must live inside the version store's node_modules/,
  );
  const writable = makeStore(t, { root: tempDir(t, "cingcing-cem-writable-") });
  chmodSync(writable.root, 0o777);
  assert.throws(() => pinnedCliStore(writable.entry), /not immutable/);
});

test("the migration derives the single-field proposal and freezes its proof; a re-pin is a no-op round", (t) => {
  const store = makeStore(t);
  const state = makeState(t);
  const predecessorSite = makePredecessorSite(t);
  const successorStage = tempDir(t, "cingcing-cem-succ-");
  const { review } = makeReview({ store, predecessorSite, successorStage });
  const parsed = readClaudeExecutableMigration(review, { successorStage });
  const { proposal, migration } = claudeExecutableMigration({
    review: parsed,
    reviewFile: review,
    predecessorSite,
    predecessorSiteSha256: sha(JSON.stringify(predecessorSite)),
    stage: successorStage,
    state,
    claudeLedgerId: predecessorSite.claudeLedgerId,
    versionOf: probe("2.1.81"),
  });
  // Only the executable moved; every other profile field and every project
  // binding is the predecessor's own.
  const { executable: _old, ...rest } = predecessorSite.managedClaudeRouting.profile;
  const { executable: _new, ...newRest } = proposal.profile;
  assert.deepEqual(newRest, rest);
  assert.equal(proposal.profile.executable, store.entry);
  assert.deepEqual(proposal.projects, predecessorSite.managedClaudeRouting.projects);
  assert.equal(migration.kind, "executable-only");
  assert.equal(migration.changed, true);
  assert.equal(migration.executable, store.entry);
  assert.equal(migration.entrySha256, sha(readFileSync(store.entry)));
  assert.equal(migration.cliTreeSha256, store.treeSha256);
  assert.equal(migration.files, 4);
  assert.equal(
    migration.packageIntegrity,
    JSON.parse(review.json).packageIntegrity,
  );
  assert.equal(
    migration.sessionIdentity.capabilityVersion,
    "claude-2.1.81-stream-json-v1",
  );
  assert.deepEqual(migration.from, predecessorSite.managedClaudeRouting.profile);
  assert.deepEqual(migration.to, proposal.profile);
  assert.deepEqual(migration.review, review);

  // The next generation re-pins the same store: accepted, recorded unchanged.
  const repin = makePredecessorSite(t, { executable: store.entry });
  const { review: repinReview } = makeReview({ store, predecessorSite: repin, successorStage });
  const round2 = claudeExecutableMigration({
    review: readClaudeExecutableMigration(repinReview, { successorStage }),
    reviewFile: repinReview,
    predecessorSite: repin,
    predecessorSiteSha256: sha(JSON.stringify(repin)),
    stage: successorStage,
    state,
    claudeLedgerId: repin.claudeLedgerId,
    versionOf: probe("2.1.81"),
  });
  assert.equal(round2.migration.changed, false);
  assert.equal(round2.proposal.profile.executable, store.entry);
});

test("the real probe qualifies a pinned entry the launcher would run", (t) => {
  const store = makeStore(t);
  assert.equal(realCliVersionOf(store.entry), "2.1.81 (Claude Code)");
});

test("the migration refuses a predecessor, digest, build, ledger or binding that does not bind", (t) => {
  const store = makeStore(t);
  const state = makeState(t);
  const successorStage = tempDir(t, "cingcing-cem-succ-");
  const base = makePredecessorSite(t);
  const run = (overrides = {}) => {
    const predecessorSite = overrides.predecessorSite ?? base;
    const { review } = makeReview({
      store,
      predecessorSite: overrides.reviewFrom ?? predecessorSite,
      successorStage,
      overrides: overrides.proof ?? {},
    });
    return claudeExecutableMigration({
      review: readClaudeExecutableMigration(review, { successorStage }),
      reviewFile: review,
      predecessorSite,
      predecessorSiteSha256: sha(JSON.stringify(predecessorSite)),
      stage: successorStage,
      state: overrides.state ?? state,
      claudeLedgerId: overrides.claudeLedgerId ?? predecessorSite.claudeLedgerId,
      versionOf: overrides.versionOf ?? probe("2.1.81"),
    });
  };
  // The predecessor's site bytes changed since the review.
  assert.throws(
    () =>
      claudeExecutableMigration({
        review: readClaudeExecutableMigration(
          makeReview({ store, predecessorSite: base, successorStage }).review,
          { successorStage },
        ),
        reviewFile: makeReview({ store, predecessorSite: base, successorStage }).review,
        predecessorSite: base,
        predecessorSiteSha256: "c".repeat(64),
        stage: successorStage,
        state,
        claudeLedgerId: base.claudeLedgerId,
        versionOf: probe("2.1.81"),
      }),
    /does not bind this staging's predecessor live proposal/,
  );
  assert.throws(
    () =>
      run({
        predecessorSite: { ...base, stage: tempDir(t, "cingcing-cem-pred2-") },
        reviewFrom: base,
      }),
    /does not bind this staging's predecessor live proposal/,
  );
  assert.throws(
    () => run({ predecessorSite: { ...base, managedClaudeRouting: undefined } }),
    /no whole live proposal/,
  );
  assert.throws(
    () =>
      run({
        predecessorSite: {
          ...base,
          managedClaudeRouting: { ...base.managedClaudeRouting, extra: 1 },
        },
      }),
    /no whole live proposal/,
  );
  assert.throws(
    () =>
      run({
        predecessorSite: {
          ...base,
          managedClaudeRouting: {
            ...base.managedClaudeRouting,
            profile: { ...base.managedClaudeRouting.profile, provider: "codex" },
          },
        },
      }),
    /live profile is not whole/,
  );
  assert.throws(() => run({ proof: { entrySha256: "d".repeat(64) } }), /pinned CLI digest differs/);
  assert.throws(() => run({ proof: { cliTreeSha256: "e".repeat(64) } }), /pinned CLI digest differs/);
  assert.throws(
    () => run({ proof: { packageIntegrity: "sha512-other" } }),
    /review does not match/,
  );
  assert.throws(() => run({ versionOf: probe("2.1.333") }), /not the 2\.1\.81 build/);
  assert.throws(
    () =>
      run({
        versionOf: () => {
          throw Error("spawn failed");
        },
      }),
    /did not answer --version/,
  );
  assert.throws(() => run({ claudeLedgerId: "ledger/identity/2" }), /original Claude ledger identity changed/);
  assert.throws(
    () => run({ predecessorSite: { ...base, claudeLedgerId: undefined } }),
    /original Claude ledger identity changed/,
  );
  assert.throws(
    () =>
      run({
        state: {
          ...state,
          ownerPilotLedger: { ...anchor, ownerId: "someone-else" },
        },
      }),
    /owner or chat binding differs/,
  );
  const moved = tempDir(t, "cingcing-cem-gone-");
  rmSync(moved, { recursive: true, force: true });
  assert.throws(
    () =>
      run({
        state: {
          ...state,
          projects: [{ ...state.projects[0], workspacePath: moved }],
        },
      }),
    /workspace binding changed/,
  );
  assert.throws(
    () =>
      run({
        state: { ...state, projects: [{ ...state.projects[0], status: "inactive" }] },
      }),
    /workspace binding changed/,
  );
  // A store whose bytes drifted after the review refuses too: the review's
  // digests are frozen first, then the bytes move.
  const frozen = makeReview({ store, predecessorSite: base, successorStage });
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 3;\n");
  assert.throws(
    () =>
      claudeExecutableMigration({
        review: readClaudeExecutableMigration(frozen.review, { successorStage }),
        reviewFile: frozen.review,
        predecessorSite: base,
        predecessorSiteSha256: sha(JSON.stringify(base)),
        stage: successorStage,
        state,
        claudeLedgerId: base.claudeLedgerId,
        versionOf: probe("2.1.81"),
      }),
    /drifted from the reviewed cli-tree\.json/,
  );
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 1;\n");
});

test("the frozen record re-verifies whole, and refuses proposal, store, predecessor or ledger drift", (t) => {
  const store = makeStore(t);
  const state = makeState(t);
  const successorStage = tempDir(t, "cingcing-cem-succ-");
  const predecessorStage = tempDir(t, "cingcing-cem-pred-");
  const stateDir = tempDir(t, "cingcing-cem-state-");
  writeFileSync(join(stateDir, "managed-claude.sqlite"), "claude ledger bytes");
  const predecessorSite = makePredecessorSite(t, { stage: predecessorStage });
  predecessorSite.claudeLedgerId = identity(join(stateDir, "managed-claude.sqlite"));
  const { review } = makeReview({ store, predecessorSite, successorStage });
  const parsed = readClaudeExecutableMigration(review, { successorStage });
  const { proposal, migration } = claudeExecutableMigration({
    review: parsed,
    reviewFile: review,
    predecessorSite,
    predecessorSiteSha256: sha(JSON.stringify(predecessorSite)),
    stage: successorStage,
    state,
    claudeLedgerId: predecessorSite.claudeLedgerId,
    versionOf: probe("2.1.81"),
  });
  writeFileSync(join(predecessorStage, "site.json"), JSON.stringify(predecessorSite));
  const spec = {
    stage: successorStage,
    stateDir,
    claudeLedgerId: identity(join(stateDir, "managed-claude.sqlite")),
    managedClaudeRouting: proposal,
    managedClaudeMigration: migration,
  };
  const checked = assertFrozenExecutableMigration(spec, { state, versionOf: probe("2.1.81") });
  assert.equal(checked.executable, store.entry);
  assert.equal(checked.changed, true);
  const specBytes = JSON.stringify(spec);
  const pin = { siteSha256: sha(specBytes), reviewSha256: review.sha256 };
  writeFileSync(join(successorStage, "site.json"), specBytes);
  writeFileSync(join(successorStage, "prepared.json"), JSON.stringify({ managedClaudeMigration: pin }));
  writeFileSync(join(successorStage, "artifacts.json"), JSON.stringify({ managedClaudeMigration: pin }));
  assert.deepEqual(readFrozenExecutableReleasePin(spec), pin);
  const { managedClaudeMigration: _removed, ...withoutMigration } = spec;
  assert.throws(() => readFrozenExecutableReleasePin(withoutMigration), /differs from the prepared artifact/);
  writeFileSync(join(successorStage, "artifacts.json"), "{}");
  assert.throws(() => readFrozenExecutableReleasePin(withoutMigration), /differs from the prepared artifact/);
  writeFileSync(join(successorStage, "artifacts.json"), JSON.stringify({ managedClaudeMigration: pin }));
  writeFileSync(join(successorStage, "site.json"), specBytes + "\n");
  assert.throws(() => readFrozenExecutableReleasePin(spec), /differs from the prepared site/);
  writeFileSync(join(successorStage, "site.json"), specBytes);
  const inherited = {
    ...spec,
    stage: tempDir(t, "cingcing-cem-inherited-"),
    ownerPilotHandoverPredecessor: { stage: successorStage },
  };
  assert.equal(assertFrozenExecutableMigration(inherited, { state, versionOf: probe("2.1.81") }).executable, store.entry);

  const refused = (mutate, message) => {
    const copy = JSON.parse(JSON.stringify(spec));
    mutate(copy);
    assert.throws(
      () => assertFrozenExecutableMigration(copy, { state, versionOf: probe("2.1.81") }),
      message,
    );
  };
  refused((c) => { c.managedClaudeMigration = undefined; }, /frozen executable migration record is not whole/);
  refused((c) => { c.managedClaudeRouting.profile.model = "glm-5.5"; }, /not the frozen migrated profile/);
  refused((c) => { c.managedClaudeMigration.to.executable = store.entry + "#"; }, /not the frozen migrated profile/);
  refused((c) => { c.managedClaudeMigration.from.model = "glm-5.5"; }, /not a single-field migration/);
  refused((c) => { c.managedClaudeMigration.review.json = "{}"; }, /review bytes changed/);
  refused((c) => {
    c.managedClaudeRouting.profile.executable = "/opt/homebrew/bin/claude";
    c.managedClaudeMigration.to.executable = "/opt/homebrew/bin/claude";
    c.managedClaudeMigration.changed = false;
  }, /does not match the approved executable/);
  refused((c) => {
    c.managedClaudeMigration.review = { json: "{}", sha256: sha("{}") };
  }, /review does not match/);
  refused((c) => { c.managedClaudeMigration.stage = tempDir(t, "cingcing-cem-succ2-"); }, /does not name this stage/);
  refused((c) => { c.claudeLedgerId = "other"; }, /original Claude ledger identity changed/);
  refused(
    (c) => { c.managedClaudeMigration.sessionIdentity.capabilityVersion = "drifted"; },
    /session identity changed/,
  );
  refused(
    (c) => { c.managedClaudeMigration.credentialRef = "claude:other:profile"; },
    /credential reference changed/,
  );
  refused(
    (c) => { c.managedClaudeMigration.workspacePath = tempDir(t, "cingcing-cem-other-ws-"); },
    /workspace binding changed/,
  );
  // The predecessor's own bytes on disk are the reviewed ones; a changed
  // predecessor proposal refuses.
  const changedPredecessor = {
    ...predecessorSite,
    managedClaudeRouting: { ...predecessorSite.managedClaudeRouting, extra: 1 },
  };
  writeFileSync(join(predecessorStage, "site.json"), JSON.stringify(changedPredecessor));
  assert.throws(
    () => assertFrozenExecutableMigration(spec, { state, versionOf: probe("2.1.81") }),
    /changed since the migration was reviewed/,
  );
  writeFileSync(join(predecessorStage, "site.json"), JSON.stringify(predecessorSite));
  // A drifted store refuses at verify.
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 4;\n");
  assert.throws(
    () => assertFrozenExecutableMigration(spec, { state, versionOf: probe("2.1.81") }),
    /drifted from the reviewed cli-tree\.json/,
  );
  writeFileSync(join(store.root, "node_modules/@img/sharp/lib/index.js"), "export default 1;\n");
  // So does a replaced Claude ledger (a new file is a new physical identity).
  rmSync(join(stateDir, "managed-claude.sqlite"));
  writeFileSync(join(stateDir, "managed-claude.sqlite"), "replaced bytes");
  assert.throws(
    () => assertFrozenExecutableMigration(spec, { state, versionOf: probe("2.1.81") }),
    /original Claude ledger identity changed/,
  );
});
