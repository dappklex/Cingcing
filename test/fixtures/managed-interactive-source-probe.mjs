// Standalone unsupported-source characterization only. No auth/model/network.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { interactiveSourceFixture } from "../helpers/managed-interactive-auth-fixture.mjs";
import {
  createManagedInteractiveAuthSource,
  claimManagedInteractiveAuthSource,
} from "../../src/managed-interactive-auth-source.mjs";
import { deferred } from "../helpers/managed-pilot-fixture.mjs";
const mode = process.argv[2];
if (!["poisoned", "reject", "raw-thenable", "raw-fulfilled"].includes(mode))
  process.exit(2);
let f;
try {
  f = await interactiveSourceFixture({ mock, after() {}, diagnostic() {} });
  let calls = 0,
    thenCalls = 0;
  const source = createManagedInteractiveAuthSource({
      ...f.options,
      onChallenge() {
        calls++;
        if (mode === "raw-thenable")
          return {
            then() {
              thenCalls++;
            },
          };
        const d = deferred({ pin: mode !== "poisoned" });
        if (mode === "poisoned") {
          Object.defineProperty(d.promise, "constructor", {
            get() {
              throw Error("synthetic constructor poison");
            },
          });
          d.reject(Error("synthetic private rejection"));
        } else if (mode === "reject")
          d.reject(Error("synthetic private rejection"));
        else {
          const v = {};
          d.resolve(v);
          v.then = () => {
            thenCalls++;
          };
        }
        return d.promise;
      },
    }),
    port = claimManagedInteractiveAuthSource({ source, service: f.service });
  port.beginRun({
    runId: "controlled-run",
    grantDeadline: Date.now() + 899000,
  });
  const request = port.challenge({
    runId: "controlled-run",
    loginId: "22222222-2222-4222-8222-222222222222",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "SYNTHETIC-ONLY",
  });
  await assert.rejects(request.decision, { code: "AUTH_SOURCE_UNAVAILABLE" });
  port.close();
  await f.relay.close();
  const status = port.status();
  assert.equal(status.parentCleanup, "unconfirmed");
  assert.equal(status.retainedParentJobs, 1);
  assert.equal(calls, 1);
  assert.equal(thenCalls, 0);
  // A clean test-process exit is NOT an Owner release/callback completion. The
  // marker remains until parent removes only this owned fixture after close.
  process.stdout.write(
    JSON.stringify({
      base: f.base,
      calls,
      thenCalls,
      parentCleanup: status.parentCleanup,
      retainedParentJobs: status.retainedParentJobs,
    }),
  );
  process.exit(0);
} catch {
  process.stdout.write(
    JSON.stringify({ failed: true, ...(f ? { base: f.base } : {}) }),
  );
  process.exit(1);
}
