// M7 (R7): the cross-generation gate's pure decision, extracted into
// scripts/rehearsal/p3-cross-generation-gate.mjs so it is importable and
// unit-pinnable. The module answers exactly one question — does a production
// state.json match the settled post-cutover signature (the pilot settlement
// present AND its own tail activation route in the blocked+closed terminal
// state) — and, if so, what the gate report carries for it
// ({tailEnabledAtPinDerivation:false, settledAt, evaluatedStateJsonSha256}).
// The driver keeps the mechanics: the one-line stderr, exit 4, the 0600
// report, the gate's position after the clone-quality guards, and the
// --p3-only pass-through; those are source-pinned here and behaviorally
// pinned by test/claude-release-cli-sequence-rehearsal.test.mjs (whose own
// gate literal must stay byte-identical to the module's export — pinned
// below).
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { P3_GATE_LINE, p3GateVerdict } from "../scripts/rehearsal/p3-cross-generation-gate.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const modulePath = join(root, "scripts/rehearsal/p3-cross-generation-gate.mjs");
const driverPath = join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs");
const moduleText = readFileSync(modulePath, "utf8");
const driverText = readFileSync(driverPath, "utf8");

const approvalId = "independent_login_renewal";
const settledAt = "2026-11-29T14:25:45.000Z";
const activationId = "act-7c1f";

// The settled post-cutover signature: the settlement present, and THE tail
// route that belongs to it (approvalId AND the settlement's own activationId)
// blocked + closed.
function settledStateBytes({ state = "blocked", code = "closed", routeActivation = activationId } = {}) {
  return JSON.stringify({
    ownerPilotSettlement: { activationId, settledAt },
    managedRuntimeRoutes: {
      activations: [
        { approvalId, activationId: routeActivation, state, code },
      ],
    },
  });
}

test("P3_GATE_LINE is the exact refusal line the driver writes to stderr", () => {
  assert.equal(
    P3_GATE_LINE,
    "P1 chain needs a pre-settlement production state; this site is post-cutover — use --p3-only",
  );
});

test("the settled post-cutover signature returns the gate report with the exact three fields", () => {
  const bytes = settledStateBytes();
  const verdict = p3GateVerdict(bytes, { independentLoginRenewal: approvalId });
  assert.notEqual(verdict, null);
  assert.deepEqual(Object.keys(verdict).sort(), [
    "evaluatedStateJsonSha256",
    "settledAt",
    "tailEnabledAtPinDerivation",
  ]);
  assert.equal(verdict.tailEnabledAtPinDerivation, false);
  assert.equal(verdict.settledAt, settledAt);
  assert.equal(
    verdict.evaluatedStateJsonSha256,
    createHash("sha256").update(bytes).digest("hex"),
  );
});

test("the digest is over the bytes as given — string and Buffer of the same bytes agree", () => {
  const bytes = settledStateBytes();
  const asString = p3GateVerdict(bytes, { independentLoginRenewal: approvalId });
  const asBuffer = p3GateVerdict(Buffer.from(bytes, "utf8"), {
    independentLoginRenewal: approvalId,
  });
  assert.equal(asString.evaluatedStateJsonSha256, asBuffer.evaluatedStateJsonSha256);
});

test("settledAt carries null when the settlement has no settledAt", () => {
  const bytes = JSON.stringify({
    ownerPilotSettlement: { activationId },
    managedRuntimeRoutes: {
      activations: [{ approvalId, activationId, state: "blocked", code: "closed" }],
    },
  });
  const verdict = p3GateVerdict(bytes, { independentLoginRenewal: approvalId });
  assert.notEqual(verdict, null);
  assert.equal(verdict.settledAt, null);
});

test("every pre-settlement shape returns null — no settlement, tail not terminal, route not the settlement's own", () => {
  const opts = { independentLoginRenewal: approvalId };
  // No settlement at all.
  assert.equal(
    p3GateVerdict(
      JSON.stringify({
        managedRuntimeRoutes: {
          activations: [{ approvalId, activationId, state: "blocked", code: "closed" }],
        },
      }),
      opts,
    ),
    null,
  );
  // Tail route still enabled (pre-cutover state — the P1 chain proceeds).
  assert.equal(
    p3GateVerdict(settledStateBytes({ state: "enabled", code: "open" }), opts),
    null,
  );
  // Blocked but the route not yet closed.
  assert.equal(p3GateVerdict(settledStateBytes({ code: "open" }), opts), null);
  // Closed but not blocked (not the terminal pair the gate demands).
  assert.equal(p3GateVerdict(settledStateBytes({ state: "disabled" }), opts), null);
  // Route present but approvalId differs.
  assert.equal(
    p3GateVerdict(settledStateBytes(), { independentLoginRenewal: "other_approval" }),
    null,
  );
  // Route whose activationId is not the settlement's own.
  assert.equal(
    p3GateVerdict(settledStateBytes({ routeActivation: "act-other" }), opts),
    null,
  );
  // No activations list at all.
  assert.equal(
    p3GateVerdict(JSON.stringify({ ownerPilotSettlement: { activationId, settledAt } }), opts),
    null,
  );
});

test("the route finder demands BOTH matches — a decoy sharing only the approvalId cannot satisfy the gate", () => {
  const bytes = JSON.stringify({
    ownerPilotSettlement: { activationId, settledAt },
    managedRuntimeRoutes: {
      activations: [
        // Same approvalId, wrong activationId, terminal state — must be ignored.
        { approvalId, activationId: "act-decoy", state: "blocked", code: "closed" },
        // The settlement's own route, later in the list — find() must reach it.
        { approvalId, activationId, state: "blocked", code: "closed" },
      ],
    },
  });
  const verdict = p3GateVerdict(bytes, { independentLoginRenewal: approvalId });
  assert.notEqual(verdict, null);
  assert.equal(verdict.settledAt, settledAt);
});

test("a malformed state.json throws — the module parses the bytes as given, like the driver always has", () => {
  assert.throws(() => p3GateVerdict("{not json", { independentLoginRenewal: approvalId }));
});

test("a settlement that is present but not an object is bad bytes — refused, never forgiven", () => {
  const opts = { independentLoginRenewal: approvalId };
  for (const settlement of ["settled", 7, true, [activationId]]) {
    assert.throws(
      () =>
        p3GateVerdict(
          JSON.stringify({
            ownerPilotSettlement: settlement,
            managedRuntimeRoutes: {
              activations: [{ approvalId, activationId, state: "blocked", code: "closed" }],
            },
          }),
          opts,
        ),
      /ownerPilotSettlement is not an object/,
      `settlement ${JSON.stringify(settlement)} must refuse`,
    );
  }
  // A null settlement is no settlement: the pre-settlement null return.
  assert.equal(
    p3GateVerdict(
      JSON.stringify({
        ownerPilotSettlement: null,
        managedRuntimeRoutes: {
          activations: [{ approvalId, activationId, state: "blocked", code: "closed" }],
        },
      }),
      opts,
    ),
    null,
  );
});

test("a settlement that names no activation is bad bytes; a duplicated tail match is ambiguous", () => {
  const opts = { independentLoginRenewal: approvalId };
  // Missing or empty or non-string activationId.
  for (const activationIdShape of [undefined, "", 7]) {
    assert.throws(
      () =>
        p3GateVerdict(
          JSON.stringify({
            ownerPilotSettlement: { activationId: activationIdShape, settledAt },
            managedRuntimeRoutes: {
              activations: [{ approvalId, activationId, state: "blocked", code: "closed" }],
            },
          }),
          opts,
        ),
      /the settled pilot names no activation/,
      `activationId ${JSON.stringify(activationIdShape)} must refuse`,
    );
  }
  // Two activations matching approvalId AND the settlement's activationId:
  // find() used to take the first — now the ambiguity refuses.
  assert.throws(
    () =>
      p3GateVerdict(
        JSON.stringify({
          ownerPilotSettlement: { activationId, settledAt },
          managedRuntimeRoutes: {
            activations: [
              { approvalId, activationId, state: "blocked", code: "closed" },
              { approvalId, activationId, state: "blocked", code: "closed" },
            ],
          },
        }),
        opts,
      ),
    /the tail route matches more than one activation/,
  );
});

test("the module is pure: node built-ins only, no src/ import, approval id is a parameter", () => {
  const imports = [...moduleText.matchAll(/^import .*$/gm)].map((m) => m[0]);
  assert.deepEqual(imports, ['import { createHash } from "node:crypto";']);
  assert.doesNotMatch(moduleText, /^import .* from "[^"]*src\//m);
  assert.match(moduleText, /independentLoginRenewal/);
});

test("the driver delegates the decision to the module and keeps the mechanics", () => {
  // The static import.
  assert.match(
    driverText,
    /^import \{ P3_GATE_LINE, p3GateVerdict \} from "\.\/p3-cross-generation-gate\.mjs";$/m,
  );
  // The call passes the read bytes and the dynamically imported approval id.
  assert.match(
    driverText,
    /const bytes = readFileSync\(prodStateJson, "utf8"\);\s*const verdict = p3GateVerdict\(bytes, \{ independentLoginRenewal \}\);/,
  );
  // No inline residue of the extracted predicate (the --p3-only sequence's
  // own tail manipulation and the P1 assembly's tailEnabledAtPinDerivation:
  // true site fact are separate, legitimate uses).
  assert.doesNotMatch(driverText, /prodState\.ownerPilotSettlement/);
  assert.doesNotMatch(driverText, /evaluatedStateJsonSha256/);
  assert.doesNotMatch(driverText, /tailEnabledAtPinDerivation: false/);
  // Mechanics: one-line stderr, exit 4, 0600 report carrying {refusal, site}.
  assert.match(driverText, /refusal: P3_GATE_LINE,\s*site: verdict,/);
  assert.match(driverText, /chmodSync\(gateReport, 0o600\)/);
  assert.match(driverText, /process\.stderr\.write\(P3_GATE_LINE \+ "\\n"\)/);
  assert.match(driverText, /process\.exit\(4\)/);
  // Gate ordering: the clone-quality guards run BEFORE the gate evaluates —
  // the src/ approval-id import sits inside the gate block precisely so a
  // copied-out driver still refuses on its own-repo guard first.
  const ownRepoGuard = driverText.indexOf(
    '"--clone must not be this repository or any of its worktrees',
  );
  const gate = driverText.indexOf('if (!p3Only && existsSync(prodStateJson))');
  assert.notEqual(ownRepoGuard, -1);
  assert.notEqual(gate, -1);
  assert.ok(ownRepoGuard < gate, "clone-quality guard must precede the gate");
  assert.match(
    driverText,
    /if \(!p3Only && existsSync\(prodStateJson\)\) \{/,
    "--p3-only and an unreadable production state.json must skip the gate",
  );
});

test("the behavioral rehearsal suite's gate literal stays byte-identical to the module export", () => {
  const suiteText = readFileSync(
    join(root, "test/claude-release-cli-sequence-rehearsal.test.mjs"),
    "utf8",
  );
  assert.ok(suiteText.includes(JSON.stringify(P3_GATE_LINE).slice(1, -1)));
});
