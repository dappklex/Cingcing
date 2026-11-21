// Actual original worker + fake app-server, unsupported parent-source probe.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimContextAuthorityService } from "../../src/context-process.mjs";
import { workerInteractiveFixture } from "../helpers/context-worker-interactive-fixture.mjs";
import { deferred } from "../helpers/managed-pilot-fixture.mjs";
const mode = process.argv[2];
if (!["raw", "poisoned"].includes(mode)) process.exit(2);
let f;
try {
  let calls = 0,
    thenCalls = 0;
  f = await workerInteractiveFixture(
    { mock, after() {}, diagnostic() {} },
    "worker-normal",
    {
      onChallenge(_v, base) {
        calls++;
        writeFileSync(
          join(base.workspace, ".interactive-user-verified"),
          "synthetic completion",
        );
        if (mode === "raw")
          return {
            then() {
              thenCalls++;
            },
          };
        const d = deferred({ pin: false });
        Object.defineProperty(d.promise, "constructor", {
          get() {
            throw Error("synthetic poison");
          },
        });
        d.reject(Error("synthetic private rejection"));
        return d.promise;
      },
    },
  );
  await f.declare();
  const e = await f.enroll(),
    d = await f.dispatch(e.enrollmentId, "one", "current");
  const end = performance.now() + 5000;
  let state;
  for (;;) {
    state = await f.service.control("managedStatus", {
      dispatchId: d.dispatchId,
    });
    if (state.state === "blocked") break;
    if (performance.now() > end) throw Error("probe bounded phase missing");
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
  await f.relay.close();
  await claimContextAuthorityService(f.service).physical;
  const status = f.auth.status();
  assert.equal(status.retainedParentJobs, 1);
  assert.equal(status.parentCleanup, "unconfirmed");
  assert.equal(calls, 1);
  assert.equal(thenCalls, 0);
  process.stdout.write(
    JSON.stringify({
      base: f.base,
      calls,
      thenCalls,
      parentCleanup: status.parentCleanup,
      workerStopped: true,
    }),
  );
  process.exit(0);
} catch {
  process.stdout.write(
    JSON.stringify({ failed: true, ...(f ? { base: f.base } : {}) }),
  );
  process.exit(1);
}
