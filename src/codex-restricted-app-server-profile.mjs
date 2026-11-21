// Reviewed offline artifact. Only the genuine local registry can associate
// these expected bytes with a profile. No production launcher is mounted.
const versionLine = "codex-app-server 0.170.0 cingcing-context-only-v1";
const upstreamCommit = "29eb79e9866b3262a777fdf8195c1b9e63684c91";
const buildSourceCommit = "8202da19dfbb16b351c9062f102ae2b7dd2410c8";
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
      "/private/tmp/cingcing-f5f5a102-native-check.PUp745nT/volume/target/debug/codex-app-server",
    sha256: "b896dcddf5c2ca7aa75a8a50a02003d7a80127194a89b7cba6673fc6277ddf57",
  }),
  executableBytes: 481071744,
  embeddedProvenance:
    JSON.stringify({
      candidate_lock_sha256:
        "11ed3c419dcb08d7d3921f20eb4980c7a0620234c1f7ed79a2d3ca3b98f39a3e",
      full_patch_sha256:
        "d7f052d004992348315ae582710f6e5e2fa64387cd697b142cc477e7d9bf3edd",
      kind: "cingcing-context-only-debug",
      patch_source_commit: buildSourceCommit,
      source_tree_manifest_sha256:
        "7d56e02b87d44f6407733388a28ea171d125778819c00cfd3b7bae066d9b134f",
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
