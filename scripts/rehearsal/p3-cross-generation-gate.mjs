// The cross-generation gate's pure decision, extracted from the CLI sequence
// rehearsal driver so it is importable and unit-testable (M7). The P1→P2
// chain derives its release pin while the production tail is still enabled;
// on the post-cutover site (the pilot settled, its tail route blocked and
// closed) that chain is impossible. This module answers exactly one
// question: does a production state.json match that settled signature, and
// if so what the gate report carries for it. It imports nothing from src/
// (the approval-id constant is a parameter), so a copied-out driver — which
// has no src/ beside it — can load this module before its own-repo guard
// and still refuse there instead of dying on a missing module.
import { createHash } from "node:crypto";

export const P3_GATE_LINE =
  "P1 chain needs a pre-settlement production state; this site is post-cutover — use --p3-only";

// The refusal applies ONLY to this exact signature: the pilot settlement
// present AND its own tail activation route in the blocked+closed terminal
// state. A pre-settlement state (no settlement, or the tail still enabled or
// merely blocked-but-open) returns null — the caller proceeds unchanged. The
// bytes are parsed as given: a malformed state.json throws, exactly as the
// driver always has.
export function p3GateVerdict(prodStateBytes, { independentLoginRenewal } = {}) {
  const prodState = JSON.parse(prodStateBytes);
  const settled = prodState.ownerPilotSettlement;
  const tailRoute = (prodState.managedRuntimeRoutes?.activations ?? []).find(
    (a) => a.approvalId === independentLoginRenewal && a.activationId === settled?.activationId,
  );
  if (!(settled && tailRoute?.state === "blocked" && tailRoute?.code === "closed"))
    return null;
  return {
    tailEnabledAtPinDerivation: false,
    settledAt: settled.settledAt ?? null,
    evaluatedStateJsonSha256: createHash("sha256").update(prodStateBytes).digest("hex"),
  };
}
