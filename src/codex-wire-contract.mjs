// Offline protocol selection. These descriptors do not authorize a launch,
// prove an executable was measured, or establish an account or lease.
import { pilotShape } from "./managed-pilot-profile.mjs";

const release170 = Object.freeze({
  providerVersion: "0.170.0",
  platform: "darwin-arm64",
  sourceCommit: "29eb79e9866b3262a777fdf8195c1b9e63684c91",
  nativeSha256:
    "9248cfeebec9b4cc3034d5114caab10fbf426cbfa79dba410c5fa1b72762abd6",
  modelId: "gpt-6.1-sol",
});
const releaseFields = Object.keys(release170);
const legacy = Object.freeze({
  providerVersion: "0.167.0",
  capabilityVersion: "codex-0.167.0-context-v1",
});
const selected170 = Object.freeze({
  providerVersion: release170.providerVersion,
  modelId: release170.modelId,
  capabilityVersion: "codex-0.170.0-context-v1",
});
function unavailable() {
  return Object.assign(new Error("Managed Codex: capability_unavailable"), {
    code: "capability_unavailable",
    outcome: "not_submitted",
  });
}

export function selectCodex170WireContract(build) {
  if (
    !pilotShape(build, releaseFields) ||
    releaseFields.some((key) => build[key] !== release170[key])
  )
    throw unavailable();
  return selected170;
}

export function assertCodexWireContract(selection) {
  if (selection === undefined) return legacy;
  if (selection === selected170) return selected170;
  throw unavailable();
}
