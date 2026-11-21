// An offline launch contract for a separate artifact. The marker and argv do
// not attest bytes or authorize startup. No restricted artifact is registered.
const versionLine = "codex-app-server 0.170.0 cingcing-context-only-v1";

export const CODEX_RESTRICTED_170_LAUNCH = Object.freeze({
  artifactKind: "codex-app-server/cingcing-context-only-v1",
  authMethodId: "codex-device-code-cingcing-context-only-v1",
  upstreamCommit: "29eb79e9866b3262a777fdf8195c1b9e63684c91",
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
  argv: Object.freeze([
    "-c",
    'cli_auth_credentials_store="ephemeral"',
    "-c",
    'forced_login_method="chatgpt"',
    "-c",
    'model_provider="openai"',
    "-c",
    "features.hooks=false",
    "-c",
    "features.plugins=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.multi_agent_v2=false",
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
