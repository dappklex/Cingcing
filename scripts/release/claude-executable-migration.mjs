// The reviewed single-field executable migration of the staged successor's
// live Claude proposal. The next generation inherits its predecessor's
// proposal verbatim; the one reviewed exception lets the operator move ONLY
// `executable` to a plugin-dedicated, immutable absolute path — a version
// store whose whole file tree is pinned by per-file SHA-256 (cli-tree.json)
// and whose entry is the trusted, digest-pinned CLI build. The proof binds
// the current predecessor stage and its site.json bytes, this stage, the
// original new path and the trusted package digests; every other proposal
// field, any dependency or path drift refuses. The original profile, owner,
// endpoint, workspace, credential reference, stream session identity and the
// original Claude ledger identity must all stay consistent, and the frozen
// record is re-verified at every later verify of the stage.
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  claudeCredentialRef,
  claudeStreamContract,
} from "../../src/claude-managed.mjs";
import { createManagedProviderConfig } from "../../src/managed-provider-config.mjs";
import { identity, need, sha } from "./owner-pilot-site.mjs";

// The same keys the plugin's composition accepts for a Claude profile.
const profileKeys = [
  "id", "provider", "mode", "executable", "model",
  "contractVersion", "contract", "endpoint",
];
export const executableMigrationReviewKeys = [
  "version", "kind", "predecessorStage", "successorStage",
  "predecessorSiteSha256", "executable", "entrySha256",
  "cliTreeSha256", "cliVersion", "packageIntegrity",
];
const migrationKeys = [
  "version", "kind", "predecessorStage", "predecessorSiteSha256", "stage",
  "executable", "entrySha256", "cliTreeSha256", "cliVersion",
  "packageIntegrity", "files", "changed", "from", "to", "review",
  "workspacePath", "ownerId", "appId", "chatId", "credentialRef",
  "sessionIdentity",
];
const digestHex = /^[a-f0-9]{64}$/;
const cliEntry = "node_modules/@anthropic-ai/claude-code/cli.js";
const integrity =
  /^sha512-[A-Za-z0-9+/]{86}==$/;
const plain = (v) =>
  v && typeof v === "object" && !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
const without = (record, key) => {
  const { [key]: _dropped, ...rest } = record;
  return rest;
};
const fileExists = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const immutable = (path, directory = false) => {
  const value = lstatSync(path);
  need(
    (directory ? value.isDirectory() : value.isFile()) &&
      value.uid === process.getuid() &&
      (value.mode & 0o022) === 0 &&
      realpathSync.native(path) === path,
    `${directory ? "Directory" : "File"} is not immutable: ${path}`,
  );
  return value;
};
const pathExists = (path) => {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
};

// The reviewed migration request, exactly the creation-review discipline: the
// supplied hash is the independently reviewed SHA-256 of the file bytes, the
// bytes are carried so later stages verify the very same review, and the
// predecessor/successor scope must name this staging.
export function readClaudeExecutableMigration(review, scope = {}) {
  const error = "Missing or changed approved executable migration review";
  need(
    plain(review) &&
      isDeepStrictEqual(Object.keys(review).sort(), ["json", "sha256"]) &&
      typeof review.json === "string" &&
      Buffer.byteLength(review.json) <= 131072 &&
      digestHex.test(review.sha256 ?? "") &&
      sha(review.json) === review.sha256,
    error,
  );
  let proof;
  try {
    proof = JSON.parse(review.json);
  } catch {
    throw Error(error);
  }
  need(
    plain(proof) &&
      isDeepStrictEqual(
        Object.keys(proof).sort(),
        [...executableMigrationReviewKeys].sort(),
      ) &&
      proof.version === 1 &&
      proof.kind === "claude-executable-migration" &&
      [proof.predecessorStage, proof.successorStage].every(
        (path) =>
          typeof path === "string" && isAbsolute(path) && resolve(path) === path,
      ) &&
      [proof.predecessorSiteSha256, proof.entrySha256, proof.cliTreeSha256].every(
        (value) => digestHex.test(value ?? ""),
      ) &&
      integrity.test(proof.packageIntegrity ?? "") &&
      typeof proof.executable === "string" &&
      isAbsolute(proof.executable) &&
      resolve(proof.executable) === proof.executable &&
      proof.cliVersion === claudeStreamContract.providerVersion &&
      ["predecessorStage", "successorStage"].every(
        (key) => scope[key] === undefined || scope[key] === proof[key],
      ),
    "Executable migration review does not match this predecessor and successor",
  );
  return proof;
}

// The pinned version store behind the new executable: the nearest ancestor
// holding `cli-tree.json`, `package.json` and `node_modules`, with the entry
// inside that node_modules. Ordinary CLI locations (a global bin, an npm
// prefix) carry no such tree pin and refuse here — the path is
// plugin-dedicated by structure. Every regular file under the root must hash
// to exactly the reviewed tree, both directions: dependency or path drift
// refuses. npm's one expected bin symlink is accepted only at its exact path
// and target; every other symlink or special entry is drift.
export function pinnedCliStore(executable) {
  need(
    typeof executable === "string" && isAbsolute(executable),
    "New executable must be an absolute path",
  );
  let root = dirname(executable);
  for (;;) {
    if (root === dirname(root))
      throw Error("No pinned CLI version store found for the new executable");
    if (
      fileExists(join(root, "package.json")) &&
      fileExists(join(root, "package-lock.json")) &&
      statSync(join(root, "node_modules")).isDirectory?.() === true
    )
      break;
    root = dirname(root);
  }
  need(
    relative(join(root, "node_modules"), executable) !== "" &&
      !relative(join(root, "node_modules"), executable).startsWith(".."),
    "The new executable must live inside the version store's node_modules",
  );
  immutable(root, true);
  immutable(join(root, "node_modules"), true);
  const entry = immutable(executable);
  if (relative(root, executable) === cliEntry)
    need((entry.mode & 0o100) !== 0, "The approved Claude Code entry is not executable");
  const localTree = join(root, "cli-tree.json");
  const releaseRoot = dirname(dirname(root));
  const releaseTree = join(releaseRoot, "cli-tree.json");
  const treePath = fileExists(localTree) ? localTree : releaseTree;
  need(
    fileExists(treePath) &&
      (treePath === localTree ||
        (dirname(root).endsWith(`${join("/", "version-store")}`) &&
          root === join(dirname(root), claudeStreamContract.providerVersion))),
    "No pinned CLI version store tree found for the new executable",
  );
  immutable(treePath);
  const treeBytes = readFileSync(treePath);
  let tree;
  try {
    tree = JSON.parse(treeBytes);
  } catch {
    throw Error("The version store's cli-tree.json is not valid JSON");
  }
  need(
    plain(tree) &&
      Object.keys(tree).length > 0 &&
      Object.values(tree).every((value) => digestHex.test(value)),
    "The version store's cli-tree.json is not a per-file digest pin",
  );
  const actual = {};
  const links = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        immutable(path, true);
        walk(path);
      } else if (entry.isFile()) {
        immutable(path);
        actual[path.slice(root.length + 1)] = sha(readFileSync(path));
      } else if (entry.isSymbolicLink()) {
        const name = path.slice(root.length + 1);
        need(
          name === "node_modules/.bin/claude" &&
            readlinkSync(path) === "../@anthropic-ai/claude-code/cli.js",
          `The version store contains a symlink or special entry: ${path}`,
        );
        links[name] = readlinkSync(path);
      } else {
        throw Error(`The version store contains a symlink or special entry: ${path}`);
      }
    }
  };
  walk(root);
  if (treePath === localTree) delete actual["cli-tree.json"];
  need(
    isDeepStrictEqual(actual, tree),
    "The version store's file tree drifted from the reviewed cli-tree.json",
  );
  need(
    isDeepStrictEqual(links, {
      "node_modules/.bin/claude": "../@anthropic-ai/claude-code/cli.js",
    }),
    "The version store's executable link drifted from the qualified npm layout",
  );
  let lock;
  try {
    lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  } catch {
    throw Error("The version store's package-lock.json is not valid JSON");
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    throw Error("The version store's package.json is not valid JSON");
  }
  const locked = lock?.packages?.["node_modules/@anthropic-ai/claude-code"];
  need(
    manifest?.dependencies?.["@anthropic-ai/claude-code"] ===
      claudeStreamContract.providerVersion &&
    locked?.version === claudeStreamContract.providerVersion &&
      locked?.resolved ===
        `https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-${claudeStreamContract.providerVersion}.tgz` &&
      integrity.test(locked?.integrity ?? ""),
    "The version store's package-lock.json does not pin the qualified npm package",
  );
  return {
    root,
    treeSha256: sha(treeBytes),
    treePath,
    entrySha256: sha(readFileSync(executable)),
    packageIntegrity: locked.integrity,
    files: Object.keys(tree).length,
  };
}

// The real probe the releaser runs: the entry's exact build, the same
// qualification the production launcher applies before any launch. Exported
// for the offline probe-shape case; the suites inject their own `versionOf`.
export const realCliVersionOf = (executable) =>
  execFileSync(executable, ["--version"], {
    cwd: dirname(executable),
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", HOME: homedir() },
    encoding: "utf8",
    timeout: 30000,
  }).trim();

const currentBinding = (proposal, state, error) => {
  const anchor = state?.ownerPilotLedger;
  need(
    anchor &&
      proposal.projects.every(
        (entry) =>
          plain(entry) &&
          entry.projectId === anchor.projectId &&
          entry.ownerId === anchor.ownerId &&
          entry.appId === anchor.appId &&
          entry.chatId === anchor.chatId,
      ),
    `${error}: the proposal's owner or chat binding differs from the current anchor`,
  );
  const project = state.projects?.find((value) => value.id === anchor.projectId);
  need(
    project &&
      project.status === "active" &&
      project.ownerId === anchor.ownerId &&
      project.appId === anchor.appId &&
      typeof project.workspacePath === "string" &&
      isAbsolute(project.workspacePath) &&
      pathExists(project.workspacePath),
    `${error}: the anchor project's workspace binding changed`,
  );
  const workspace = realpathSync.native(project.workspacePath);
  const provider = createManagedProviderConfig({
    profiles: [proposal.profile],
    authorizedWorkspaces: [workspace],
    mode: "live",
    buildCodexInput() {
      throw Error("Executable migration does not build model input");
    },
  });
  const resolved = provider.resolve({
    providerProfileId: proposal.profile.id,
    workspacePath: workspace,
  });
  return {
    anchor,
    project,
    workspace,
    credentialRef: claudeCredentialRef(anchor.projectId, proposal.profile.id),
    sessionIdentity: provider.sessionIdentity(resolved, null),
  };
};

/**
 * Derive the successor's migrated proposal and its frozen migration record,
 * or refuse. `review` is the parsed reviewed request
 * (readClaudeExecutableMigration) and `reviewFile` the reviewed file's own
 * {json, sha256} envelope, frozen verbatim; `predecessorSite` the predecessor
 * stage's own site.json with `predecessorSiteSha256` the evidence's hash of
 * those bytes; `claudeLedgerId` this successor's identity of the Claude
 * ledger; `versionOf` overrides the real `--version` probe (tests only).
 */
export function claudeExecutableMigration({
  review,
  reviewFile,
  predecessorSite,
  predecessorSiteSha256,
  stage,
  state,
  claudeLedgerId,
  versionOf = realCliVersionOf,
}) {
  const error = "Executable migration refused";
  // The frozen record carries the reviewed file's own bytes; they must be the
  // reviewed envelope this proof parsed.
  need(
    plain(reviewFile) &&
      typeof reviewFile.json === "string" &&
      digestHex.test(reviewFile.sha256 ?? "") &&
      sha(reviewFile.json) === reviewFile.sha256,
    `${error}: the reviewed file envelope is missing or changed`,
  );
  // 当前前任: the review must name exactly the predecessor this staging bound,
  // by stage path and by the site.json bytes its evidence hashed.
  need(
    predecessorSite && plain(predecessorSite) &&
      typeof predecessorSite.stage === "string" &&
      resolve(review.predecessorStage) === resolve(predecessorSite.stage) &&
      review.predecessorSiteSha256 === predecessorSiteSha256,
    `${error}: the review does not bind this staging's predecessor live proposal`,
  );
  need(isDeepStrictEqual(review, readClaudeExecutableMigration(reviewFile, {
    predecessorStage: predecessorSite.stage,
    successorStage: stage,
  })), `${error}: the parsed review differs from the approved bytes`);
  // The proposal being migrated must be a whole one.
  const proposal = predecessorSite.managedClaudeRouting;
  need(
    plain(proposal) &&
      isDeepStrictEqual(Object.keys(proposal).sort(), ["profile", "projects"]) &&
      Array.isArray(proposal.projects) &&
      proposal.projects.length > 0,
    `${error}: the predecessor carries no whole live proposal`,
  );
  const profile = proposal.profile;
  need(
    plain(profile) &&
      isDeepStrictEqual(Object.keys(profile).sort(), [...profileKeys].sort()) &&
      profile.provider === "claude" &&
      typeof profile.executable === "string" &&
      profile.executable.length > 0,
    `${error}: the predecessor's live profile is not whole`,
  );
  // 单字段: only `executable` may move. Everything else — the profile
  // identity, mode, model, contract version, contract text, endpoint, and
  // every project binding with its digests — stays exactly the
  // predecessor's own.
  const executable = review.executable;
  const to = { ...profile, executable };
  need(
    isDeepStrictEqual(without(profile, "executable"), without(to, "executable")),
    `${error}: only the executable field may change`,
  );
  const migrated = { ...proposal, profile: to };
  // owner / workspace consistency against the CURRENT Core: the proposal's
  // bindings must still be the anchor's own audience, and the project record
  // must still hold the anchor's owner, application and an existing absolute
  // workspace.
  const before = currentBinding(proposal, state, error);
  const after = currentBinding(migrated, state, error);
  const reference = after.credentialRef;
  need(
    reference !== null &&
      reference === before.credentialRef &&
      isDeepStrictEqual(after.sessionIdentity, before.sessionIdentity),
    `${error}: the credential reference or session identity would change`,
  );
  need(
    after.workspace === before.workspace &&
      after.project.workspacePath === before.project.workspacePath &&
      after.anchor.projectId === before.anchor.projectId &&
      after.anchor.ownerId === before.anchor.ownerId &&
      after.anchor.appId === before.anchor.appId &&
      after.anchor.chatId === before.anchor.chatId,
    `${error}: the owner or workspace binding would change`,
  );
  // 原库身份: the Claude ledger this generation reads must be exactly the
  // predecessor's fixed file, by physical identity.
  need(
    typeof predecessorSite.claudeLedgerId === "string" &&
      predecessorSite.claudeLedgerId.length > 0 &&
      claudeLedgerId === predecessorSite.claudeLedgerId,
    `${error}: the original Claude ledger identity changed`,
  );
  // 受信包摘要: the store tree, the entry bytes and the exact build the
  // stream contract qualifies — re-derived here, never trusted from words.
  const stored = pinnedCliStore(executable);
  // The only CLI executable a proposal may receive is the pinned npm entry,
  // not a dependency binary that happens to live in the same tree.
  need(
    relative(stored.root, executable) === cliEntry,
    `${error}: the new executable is not the pinned Claude Code entry`,
  );
  need(
    stored.packageIntegrity === review.packageIntegrity,
    `${error}: the pinned npm package integrity differs from the reviewed one`,
  );
  need(
    stored.entrySha256 === review.entrySha256 &&
      stored.treeSha256 === review.cliTreeSha256 &&
      stored.packageIntegrity === review.packageIntegrity,
    `${error}: the pinned CLI digest differs from the reviewed one`,
  );
  let version;
  try {
    version = versionOf(executable);
  } catch (probeError) {
    throw Error(
      `${error}: the pinned CLI build did not answer --version (${probeError?.message ?? probeError})`,
    );
  }
  need(
    version.startsWith(claudeStreamContract.providerVersion + " "),
    `${error}: the pinned CLI build is not the ${review.cliVersion} build the stream contract qualifies`,
  );
  // The migrated proposal is frozen together with the proof that binds it.
  const migration = {
    version: 1,
    kind: "executable-only",
    predecessorStage: resolve(predecessorSite.stage),
    predecessorSiteSha256,
    stage: resolve(stage),
    executable,
    entrySha256: stored.entrySha256,
    cliTreeSha256: stored.treeSha256,
    cliVersion: review.cliVersion,
    packageIntegrity: stored.packageIntegrity,
    files: stored.files,
    changed: profile.executable !== executable,
    from: profile,
    to,
    review: { json: reviewFile.json, sha256: reviewFile.sha256 },
    workspacePath: after.workspace,
    ownerId: after.anchor.ownerId,
    appId: after.anchor.appId,
    chatId: after.anchor.chatId,
    credentialRef: reference,
    sessionIdentity: after.sessionIdentity,
  };
  return { proposal: migrated, migration };
}

// The verify-side re-check of the frozen record: the store tree, the entry
// and the build are re-derived; the live proposal must still be exactly the
// migrated one; the predecessor's site.json bytes and the Claude ledger
// identity must not have drifted; the owner binding must still hold.
export function assertFrozenExecutableMigration(
  spec,
  { state, versionOf = realCliVersionOf } = {},
) {
  const migration = spec?.managedClaudeMigration;
  need(
    plain(migration) &&
      isDeepStrictEqual(Object.keys(migration).sort(), [...migrationKeys].sort()) &&
      migration.version === 1 &&
      migration.kind === "executable-only",
    "The frozen executable migration record is not whole",
  );
  const proposal = spec?.managedClaudeRouting;
  need(
    plain(proposal) &&
      isDeepStrictEqual(Object.keys(proposal).sort(), ["profile", "projects"]) &&
      isDeepStrictEqual(proposal.profile, migration.to) &&
      Array.isArray(proposal.projects) &&
      proposal.projects.length > 0,
    "The live proposal is not the frozen migrated profile or projects",
  );
  need(
    plain(migration.from) &&
      plain(migration.to) &&
      migration.changed === (migration.from.executable !== migration.to.executable) &&
      isDeepStrictEqual(
        without(migration.from, "executable"),
        without(migration.to, "executable"),
      ),
    "The frozen migration record is not a single-field migration",
  );
  need(
    plain(migration.review) &&
      isDeepStrictEqual(Object.keys(migration.review).sort(), ["json", "sha256"]) &&
      sha(migration.review.json) === migration.review.sha256,
    "The frozen migration review bytes changed",
  );
  need(
    typeof migration.stage === "string" && resolve(migration.stage) === migration.stage &&
      typeof migration.predecessorStage === "string" &&
      digestHex.test(migration.predecessorSiteSha256 ?? ""),
    "The frozen migration record does not name this stage",
  );
  if (migration.stage !== spec.stage) {
    const priorStage = spec.ownerPilotHandoverPredecessor?.stage;
    need(typeof priorStage === "string" && priorStage !== spec.stage,
      "The frozen migration record does not name this stage");
    const prior = JSON.parse(readFileSync(join(priorStage, "site.json"), "utf8"));
    need(prior.stage === priorStage && readFrozenExecutableReleasePin(prior) &&
      isDeepStrictEqual(prior.managedClaudeMigration, migration) &&
      isDeepStrictEqual(prior.managedClaudeRouting, proposal),
    "The inherited executable migration differs from the prepared predecessor");
  } else if (spec.ownerPilotHandoverPredecessor) {
    need(spec.ownerPilotHandoverPredecessor.stage === migration.predecessorStage,
      "The frozen migration does not name the release predecessor");
  }
  const review = readClaudeExecutableMigration(migration.review, {
    predecessorStage: migration.predecessorStage,
    successorStage: migration.stage,
  });
  need(
    review.predecessorSiteSha256 === migration.predecessorSiteSha256 &&
      review.executable === migration.executable &&
      review.executable === proposal.profile.executable &&
      review.entrySha256 === migration.entrySha256 &&
      review.cliTreeSha256 === migration.cliTreeSha256 &&
      review.packageIntegrity === migration.packageIntegrity &&
      review.cliVersion === migration.cliVersion,
    "The frozen migration does not match the approved executable and review",
  );
  // The predecessor stage's own record must still be the reviewed bytes.
  const predecessorBytes = readFileSync(
    join(migration.predecessorStage, "site.json"),
  );
  need(
    sha(predecessorBytes) === migration.predecessorSiteSha256,
    "The predecessor's live proposal changed since the migration was reviewed",
  );
  const predecessorSite = JSON.parse(predecessorBytes);
  need(
    plain(predecessorSite.managedClaudeRouting) &&
      predecessorSite.stage === migration.predecessorStage &&
      isDeepStrictEqual(
        predecessorSite.managedClaudeRouting.profile,
        migration.from,
      ) &&
      isDeepStrictEqual(
        predecessorSite.managedClaudeRouting.projects,
        proposal.projects,
      ),
    "The predecessor proposal no longer matches the frozen migration",
  );
  // The store, the entry and the build, re-derived at every verify.
  const store = assertPinnedExecutableLaunch(spec, migration.executable);
  need(
    versionOf(migration.executable).startsWith(
      claudeStreamContract.providerVersion + " ",
    ),
    `The pinned CLI build is not the ${migration.cliVersion} build the stream contract qualifies`,
  );
  need(
    typeof spec.claudeLedgerId === "string" &&
      predecessorSite.claudeLedgerId === spec.claudeLedgerId &&
      spec.claudeLedgerId === identity(join(spec.stateDir, "managed-claude.sqlite")),
    "The original Claude ledger identity changed since staging",
  );
  const current = currentBinding(proposal, state, "Executable migration verify refused");
  need(
    current.workspace === migration.workspacePath,
    "The migrated proposal's workspace binding changed",
  );
  need(
    migration.from.id === migration.to.id &&
      current.anchor.ownerId === migration.ownerId &&
      current.anchor.appId === migration.appId &&
      current.anchor.chatId === migration.chatId,
    "The migrated proposal's owner binding changed",
  );
  need(
    current.credentialRef === migration.credentialRef,
    "The migrated proposal's credential reference changed",
  );
  need(
    isDeepStrictEqual(current.sessionIdentity, migration.sessionIdentity),
    "The migrated proposal's session identity changed",
  );
  return {
    executable: migration.executable,
    entrySha256: store.entrySha256,
    files: store.files,
    cliVersion: migration.cliVersion,
    changed: migration.changed,
  };
}

// Runtime gets the resolved path that the adapter will actually execute.
// There is no version-command or credential read until the bytes match.
export function assertPinnedExecutableLaunch(spec, binary) {
  const migration = spec.managedClaudeMigration;
  need(binary === migration.executable && binary === spec.managedClaudeRouting.profile.executable,
    "The launch path does not match the approved executable");
  const store = pinnedCliStore(binary);
  need(relative(store.root, binary) === cliEntry &&
    store.entrySha256 === migration.entrySha256 &&
    store.treeSha256 === migration.cliTreeSha256 &&
    store.packageIntegrity === migration.packageIntegrity &&
    store.files === migration.files,
  "The pinned CLI store drifted from the frozen migration");
  return store;
}

export function readFrozenExecutableReleasePin(site) {
  const artifacts = JSON.parse(readFileSync(join(site.stage, "artifacts.json"), "utf8"));
  const preparedFile = join(site.stage, "prepared.json");
  const preparedPin = fileExists(preparedFile)
    ? JSON.parse(readFileSync(preparedFile, "utf8")).managedClaudeMigration
    : undefined;
  const pin = artifacts.managedClaudeMigration;
  need(isDeepStrictEqual(pin, preparedPin) && Boolean(pin) === Boolean(site.managedClaudeMigration),
    "The executable migration pin differs from the prepared artifact");
  if (!pin) return undefined;
  const bytes = readFileSync(join(site.stage, "site.json"));
  need(plain(pin) &&
    isDeepStrictEqual(Object.keys(pin).sort(), ["reviewSha256", "siteSha256"]) &&
    pin.reviewSha256 === site.managedClaudeMigration.review.sha256 &&
    pin.siteSha256 === sha(bytes) &&
    isDeepStrictEqual(JSON.parse(bytes), JSON.parse(JSON.stringify(site))),
  "The executable migration differs from the prepared site or review");
  return pin;
}
