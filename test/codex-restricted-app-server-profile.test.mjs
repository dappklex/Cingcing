import assert from "node:assert/strict";
import test from "node:test";
import {
  CODEX_RESTRICTED_170_LAUNCH,
  assertCodexRestricted170Version,
} from "../src/codex-restricted-app-server-profile.mjs";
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
