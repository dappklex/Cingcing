// Offline protocol selection. These descriptors do not authorize a launch,
// prove an executable was measured, or establish an account or lease.
import { pilotShape } from "./managed-pilot-profile.mjs";
import { CODEX_170_RELEASE as release170 } from "./codex-170-release.mjs";
import { CODEX_RESTRICTED_170_LAUNCH } from "./codex-restricted-app-server-profile.mjs";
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

// Both reviewed builds speak the same wire dialect. This is only selection,
// after the auth owner has measured the particular executable.
export function selectCodexRestricted170WireContract(build) {
  if (build !== CODEX_RESTRICTED_170_LAUNCH) throw unavailable();
  return selected170;
}

export function assertCodexWireContract(selection) {
  if (selection === undefined) return legacy;
  if (selection === selected170) return selected170;
  throw unavailable();
}
