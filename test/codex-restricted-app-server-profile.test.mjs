import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { interactiveSourceFixture } from "./helpers/managed-interactive-auth-fixture.mjs";
import { profileRecord } from "./helpers/managed-pilot-fixture.mjs";
import { fakeRestrictedStdio } from "./helpers/restricted-auth-stdio.mjs";
import { clock } from "./fixtures/codex-device-auth.mjs";
import {
  CODEX_RESTRICTED_170_LAUNCH,
  assertCodexRestricted170Version,
} from "../src/codex-restricted-app-server-profile.mjs";
import { createCodexRestricted170Session } from "../src/codex-interactive-auth.mjs";
import { createManagedCodexRestricted170PilotProfiles } from "../src/managed-pilot-profile.mjs";
import {
  CODEX_170_PATH,
  CODEX_170_RELEASE,
} from "../src/codex-170-release.mjs";

test("restricted standalone dialect carries neither the CLI launch subcommand nor its version line", () => {
  assert.deepEqual(CODEX_RESTRICTED_170_LAUNCH.probeArgv, ["--version"]);
  assert.deepEqual(CODEX_RESTRICTED_170_LAUNCH.argv.slice(-3), [
    "--listen",
    "stdio://",
    "--strict-config",
  ]);
  assert.equal(CODEX_RESTRICTED_170_LAUNCH.argv.includes("app-server"), false);
  assert.ok(CODEX_RESTRICTED_170_LAUNCH.argv.includes("agents.enabled=false"));
  assert.equal(CODEX_RESTRICTED_170_LAUNCH.modelId, "gpt-6.1-sol");
  assert.equal(
    assertCodexRestricted170Version(
      "codex-app-server 0.170.0 cingcing-context-only-v1\n",
    ),
    undefined,
  );
  for (const line of [
    "codex-cli 0.170.0",
    "codex-app-server 0.170.0",
    "codex-app-server 0.170.0 cingcing-context-only-v2",
  ])
    assert.throws(() => assertCodexRestricted170Version(line), {
      code: "AUTH_EXECUTABLE_MISMATCH",
    });
});

test("no restricted profile is issuable without separately reviewed bytes", () => {
  const options = {
    records: [
      {
        providerVersion: "0.170.0",
        modelId: "gpt-6.1-sol",
        authMethodId: CODEX_RESTRICTED_170_LAUNCH.authMethodId,
        executableIdentity: {
          realpath: CODEX_170_PATH,
          sha256: CODEX_170_RELEASE.nativeSha256,
        },
      },
    ],
  };
  for (const candidate of [
    options,
    {
      records: [
        {
          ...options.records[0],
          executableIdentity: {
            realpath: "/tmp/codex-app-server",
            sha256: "a".repeat(64),
          },
        },
      ],
    },
    { ...options, approval: true },
  ])
    assert.throws(
      () => createManagedCodexRestricted170PilotProfiles(candidate),
      { code: "PILOT_RESTRICTED_ARTIFACT_UNQUALIFIED" },
    );
});

test("only the pinned restricted identity enters the genuine profile registry", () => {
  const identity = CODEX_RESTRICTED_170_LAUNCH.executableIdentity;
  const record = {
    profileId: "restricted",
    revision: 1,
    provider: "codex",
    providerVersion: "0.170.0",
    executableIdentity: identity,
    modelId: CODEX_RESTRICTED_170_LAUNCH.modelId,
    authMethodId: CODEX_RESTRICTED_170_LAUNCH.authMethodId,
    contractVersion: "contract-v1",
    contract: "Read only.",
    accountRef: "synthetic-account",
    costApprovalId: "synthetic-cost",
  };
  const profiles = createManagedCodexRestricted170PilotProfiles({
    records: [record],
  });
  const issued = profiles.get("restricted");
  assert.deepEqual(issued.executableIdentity, identity);
  assert.ok(Object.isFrozen(issued));
  for (const patch of [
    {
      realpath:
        "/private/tmp/cingcing-f5f5a102-native-check.PUp745nT/volume/target/debug/codex-app-server",
      sha256:
        "b896dcddf5c2ca7aa75a8a50a02003d7a80127194a89b7cba6673fc6277ddf57",
    },
    { realpath: "/private/tmp/replacement/codex-app-server" },
    {
      sha256:
        "427968d20b0cc7a34dbfd47d013169d537bf9a00a896c0ab6f06a5f8b7e61c1a",
    },
  ]) {
    assert.throws(
      () =>
        createManagedCodexRestricted170PilotProfiles({
          records: [
            { ...record, executableIdentity: { ...identity, ...patch } },
          ],
          approval: true,
        }),
      { code: "PILOT_RESTRICTED_ARTIFACT_UNQUALIFIED" },
    );
    assert.throws(
      () =>
        createManagedCodexRestricted170PilotProfiles({
          records: [
            { ...record, executableIdentity: { ...identity, ...patch } },
          ],
        }),
      { code: "PILOT_RESTRICTED_ARTIFACT_UNQUALIFIED" },
    );
  }
  const controlOptions = {
    profiles,
    profileId: "restricted",
    workspaceRealpath: "/fixture/private",
    owner: {},
    domain: {},
    relay: {},
    service: {},
    attachment: {},
    processRegistry: {
      track() {
        assert.fail("must not spawn");
      },
    },
    startupInputs: {
      sourceCommit: CODEX_RESTRICTED_170_LAUNCH.buildSourceCommit,
      stableAdministratorInputs: true,
      independentConfigServer: "absent",
    },
    onChallenge() {
      assert.fail("must not authenticate");
    },
    accountWitness: {
      userIdSha256: "a".repeat(64),
      workspaceId: "synthetic-workspace",
      backendOrigin: "https://chatgpt.com",
    },
    contextMcp: { endpoint: "http://127.0.0.1:9/mcp", token: "a".repeat(64) },
    grantDeadline: 1000,
  };
  assert.throws(() => createCodexRestricted170Session(controlOptions), {
    code: "AUTHORITY_CHANGED",
  });
  assert.throws(
    () =>
      createCodexRestricted170Session({
        ...controlOptions,
        profiles: { ...profiles },
      }),
    { code: "PILOT_PROFILE_UNAVAILABLE" },
  );
});

const launch = CODEX_RESTRICTED_170_LAUNCH;
const endpoint = "http://127.0.0.1:9/mcp";
const witness = Object.freeze({
  userIdSha256: createHash("sha256").update("synthetic-user").digest("hex"),
  workspaceId: "synthetic-workspace",
  backendOrigin: "https://fixture.invalid",
});

function restrictedProfiles() {
  return createManagedCodexRestricted170PilotProfiles({
    records: [
      profileRecord({
        providerVersion: launch.providerVersion,
        executableIdentity: launch.executableIdentity,
        modelId: launch.modelId,
        authMethodId: launch.authMethodId,
      }),
    ],
  });
}

function restrictedOptions(f, profiles) {
  const time = clock();
  return {
    profiles,
    profileId: "profile",
    workspaceRealpath: f.workspace,
    relay: f.relay,
    service: f.service,
    attachment: f.attachment,
    owner: f.owner,
    domain: f.domain,
    processRegistry: {
      track() {
        assert.fail("unexpected launch");
      },
    },
    startupInputs: {
      ...f.options.startupInputs,
      sourceCommit: launch.buildSourceCommit,
    },
    contextMcp: { endpoint, token: "a".repeat(64) },
    clock: {
      now: time.now,
      setTimeout: time.setTimeout,
      clearTimeout: time.clearTimeout,
    },
    grantDeadline: time.now() + 900000,
    accountWitness: witness,
    onChallenge() {
      assert.fail("unexpected login");
    },
  };
}

test("a genuine legacy attachment cannot be paired with a restricted profile", async (t) => {
  const f = await interactiveSourceFixture(t);
  assert.throws(
    () =>
      createCodexRestricted170Session(
        restrictedOptions(f, restrictedProfiles()),
      ),
    { code: "AUTHORITY_CHANGED" },
  );
});

test("the restricted control requires the original profile issuer and service, and refuses an unmounted artifact", async (t) => {
  const profiles = restrictedProfiles();
  const f = await interactiveSourceFixture(t, { profiles });
  const options = restrictedOptions(f, profiles);
  for (const patch of [
    { profiles: restrictedProfiles() },
    { service: {} },
    { domain: {} },
    { owner: {} },
  ]) {
    assert.throws(
      () => createCodexRestricted170Session({ ...options, ...patch }),
      {
        code: "AUTHORITY_CHANGED",
      },
    );
  }
  // Exercise the real missing path when the private image is detached.
  if (
    await stat(launch.executableIdentity.realpath).then(
      () => true,
      () => false,
    )
  ) {
    const fs = (await import("node:fs/promises")).default;
    const originalRealpath = fs.realpath;
    t.mock.method(fs, "realpath", async (path, ...args) => {
      if (path === launch.executableIdentity.realpath)
        throw Object.assign(new Error("isolated image unavailable"), {
          code: "ENOENT",
        });
      return originalRealpath(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
  }
  const control = createCodexRestricted170Session(options);
  await assert.rejects(control.open(), { code: "AUTH_EXECUTABLE_MISMATCH" });
  await control.close();
  assert.equal(control.status().cleanup, "confirmed");
});

// This binary is only opened for runtime hash verification. Every spawn in
// this test is replaced below, including the version probe and auth RPCs.
test("measured restricted launcher uses standalone argv and the owned controller with fake stdio", async (t) => {
  const path = launch.executableIdentity.realpath;
  if (
    !(await stat(path).then(
      () => true,
      () => false,
    ))
  ) {
    t.skip("private debug image is unavailable");
    return;
  }
  const profiles = restrictedProfiles();
  const f = await interactiveSourceFixture(t, { profiles });
  const launches = [],
    requests = [],
    challenges = [];
  t.mock.method(childProcess, "spawn", (executable, argv, options) => {
    assert.equal(executable, path);
    const probe = argv.length === 1;
    assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
    launches.push({ probe, ...options });
    return fakeRestrictedStdio(probe, options, requests, endpoint);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const tracked = [];
  const control = createCodexRestricted170Session({
    ...restrictedOptions(f, profiles),
    processRegistry: {
      track({ role }) {
        tracked.push(role);
      },
    },
    onChallenge(challenge) {
      challenges.push(challenge.userCode);
    },
  });
  try {
    const session = await control.open();
    assert.deepEqual(tracked, ["probe", "app-server"]);
    assert.deepEqual(challenges, ["SYNTHETIC-ONLY"]);
    assert.equal(launches[1].env.HOME, launches[1].env.CODEX_HOME);
    assert.equal(launches[1].cwd, join(launches[1].env.HOME, "cwd"));
    assert.equal(session.capabilities.providerVersion, "0.170.0");
    for (let i = 1; i <= 2; i++) {
      const result = await session.submit([
        { type: "text", text: "offline fixture" },
      ]);
      assert.equal(result.turnId, `turn-${i}`);
    }
    await assert.rejects(session.submit([{ type: "text", text: "third" }]), {
      code: "session_capacity",
    });
    assert.equal(requests.filter((m) => m === "turn/start").length, 2);
    assert.deepEqual(
      requests.filter((m) => m.startsWith("account/")),
      ["account/login/start", "account/read"],
    );
  } finally {
    await control.close();
  }
  await assert.rejects(stat(launches[1].env.HOME), { code: "ENOENT" });
});

test("original fork declares the measured v5 profile and matches the original account, route and tier", async (t) => {
  const {
    createManagedInteractiveAuthSource,
    claimManagedInteractiveAuthSource,
  } = await import("../src/managed-interactive-auth-source.mjs");
  const { claimContextInteractiveAuthService } = await import(
    "../src/context-process.mjs"
  );
  const profiles = restrictedProfiles();
  const f = await interactiveSourceFixture(t, { profiles, realWorker: true });
  const expected = { ...witness, planType: "pro" };
  let challenges = 0;
  const source = createManagedInteractiveAuthSource({
    ...f.options,
    startupInputs: restrictedOptions(f, profiles).startupInputs,
    accountPredicate: expected,
    onChallenge() {
      challenges++;
    },
  });
  expected.workspaceId = "changed-after-capture";
  const port = claimManagedInteractiveAuthSource({
    source,
    service: f.service,
  });
  f.sources.add(port);
  const observed = {
    requiresOpenaiAuth: true,
    userId: "synthetic-user",
    account: {
      type: "chatgpt",
      email: null,
      workspaceName: null,
      planType: "pro",
    },
    workspaceRouting: {
      chatgptAccountId: witness.workspaceId,
      backendOrigin: witness.backendOrigin,
      accountRoutingOverride: "NO_CONSTRAINT",
    },
  };
  port.assertAccount(observed);
  for (const change of [
    { userId: "another-user" },
    { account: { ...observed.account, planType: "free" } },
    {
      workspaceRouting: {
        ...observed.workspaceRouting,
        chatgptAccountId: "other",
      },
    },
    {
      workspaceRouting: {
        ...observed.workspaceRouting,
        backendOrigin: "https://other.invalid",
      },
    },
  ])
    assert.throws(() => port.assertAccount({ ...observed, ...change }));
  const fork = claimContextInteractiveAuthService(f.service);
  await assert.rejects(fork.declare({ ...source }));
  await fork.declare(source);
  assert.throws(() =>
    createCodexRestricted170Session(restrictedOptions(f, profiles)),
  );
  assert.equal(challenges, 0);
});
