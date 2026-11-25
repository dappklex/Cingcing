// Reviewed offline artifact. Only the genuine local registry can associate
// these expected bytes with a profile. No production launcher is mounted.
const versionLine = "codex-app-server 0.170.0 cingcing-context-only-v1";
const upstreamCommit = "29eb79e9866b3262a777fdf8195c1b9e63684c91";
const buildSourceCommit = "8651352a59f56d32be687ab05333c980f3ede9dc";
const artifactSha256 = "2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f";
const disabledFeatures = Object.freeze([
  "hooks",
  "plugins",
  "apps",
  "multi_agent_v2",
]);

export const CODEX_RESTRICTED_170_LAUNCH = Object.freeze({
  artifactKind: "codex-app-server/cingcing-context-only-v1",
  authMethodId: "codex-device-code-cingcing-context-only-v1",
  upstreamCommit,
  buildSourceCommit,
  executableIdentity: Object.freeze({
    realpath:
      `/Users/shuli/orca/projects/Cingcing/.cingcing/releases/restricted-v5/artifacts/${artifactSha256}/mount/codex-app-server`,
    sha256: artifactSha256,
  }),
  executableBytes: 481106512,
  embeddedProvenance:
    JSON.stringify({
      candidate_lock_sha256:
        "11ed3c419dcb08d7d3921f20eb4980c7a0620234c1f7ed79a2d3ca3b98f39a3e",
      full_patch_sha256:
        "9758d07fad38a67e79560b934f95d4c0dad941abc039e767382022ea8846dcc8",
      kind: "cingcing-context-only-debug",
      patch_source_commit: buildSourceCommit,
      source_tree_manifest_sha256:
        "40a6321336568549bc3f82e253ea81a5b6ea8a7ac66efc03e752fd0ebf80de71",
      target: "aarch64-apple-darwin",
      upstream_commit: upstreamCommit,
    }) + "\n",
  platform: "darwin-arm64",
  providerVersion: "0.170.0",
  modelId: "gpt-6.1-sol",
  identityFields: Object.freeze([
    "realpath",
    "sha256",
    "buildSourceCommit",
    "patchSha256",
  ]),
  probeArgv: Object.freeze(["--version"]),
  versionLine,
  disabledFeatures,
  argv: Object.freeze([
    "-c",
    'cli_auth_credentials_store="ephemeral"',
    "-c",
    'forced_login_method="chatgpt"',
    "-c",
    'model_provider="openai"',
    ...disabledFeatures.flatMap((key) => ["-c", `features.${key}=false`]),
    "-c",
    "agents.enabled=false",
    "-c",
    'web_search="disabled"',
    "--listen",
    "stdio://",
    "--strict-config",
  ]),
});

export function assertCodexRestricted170Version(stdout) {
  if (stdout !== versionLine && stdout !== versionLine + "\n")
    throw Object.assign(new Error("Restricted app-server version mismatch"), {
      code: "AUTH_EXECUTABLE_MISMATCH",
      outcome: "not_submitted",
    });
}
