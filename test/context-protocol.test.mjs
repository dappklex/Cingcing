import test from "node:test";
import assert from "node:assert/strict";
import {
  validateControl,
  validControlId,
  publicControlError,
} from "../src/context-protocol.mjs";
test("private IPC bounds and fixed errors reject unsafe shapes without invoking getters", () => {
  for (const id of ["", "x".repeat(129), {}, "a b", 0, 1, -1, null, true])
    assert.equal(validControlId(id), false);
  assert.equal(validControlId("request-1"), true);
  for (const args of [
    { dispatchId: "x", proof: {} },
    { dispatchId: "x", token: "x" },
    { dispatchId: "x", config: {} },
    { dispatchId: "x".repeat(16 * 1024 * 1024) },
  ])
    assert.throws(() => validateControl("managedStatus", args));
  const args = {};
  Object.defineProperty(args, "dispatchId", {
    get() {
      throw Error("PRIVATE_GETTER");
    },
  });
  assert.throws(() => validateControl("managedStatus", args), {
    message: "Context service control failed",
  });
  const nested = {};
  nested.self = nested;
  assert.throws(() => validateControl("managedEnroll", { scope: nested }));
  assert.deepEqual(
    publicControlError({ code: "SQLITE_PRIVATE", message: "PRIVATE_SECRET" }),
    { code: "context_control_failed", outcome: "not_submitted" },
  );
  assert.deepEqual(
    publicControlError({
      code: "store_unavailable",
      message: "PRIVATE",
      outcome: "outcome_unknown",
    }),
    { code: "store_unavailable", outcome: "outcome_unknown" },
  );
});
