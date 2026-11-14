import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// The parent imports no SDK and changes no Promise, network or error globals.
// Every singleton/adapter mutation is confined to a bounded fresh Node child.
async function runFixture(scenario) {
  const child = spawn(
    process.execPath,
    [
      "--unhandled-rejections=strict",
      fileURLToPath(new URL("fixtures/feishu-sdk-handoff.mjs", import.meta.url)),
      scenario,
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {},
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let bytes = 0, stdout = "", stderr = "", failure, exit;
  const timer = setTimeout(() => {
    failure = "child deadline";
    child.kill("SIGKILL");
  }, 8000);
  for (const [stream, name] of [[child.stdout, "out"], [child.stderr, "err"]]) {
    stream.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 16384) {
        failure = "child output limit";
        child.kill("SIGKILL");
        return;
      }
      if (name === "out") stdout += chunk;
      else stderr += chunk;
    });
  }
  child.on("error", () => { failure = "child spawn failed"; });
  child.on("exit", (code, signal) => { exit = { code, signal }; });
  await new Promise((resolve) => child.once("close", resolve));
  clearTimeout(timer);
  // Receipt requires actual exit AND both stdio EOFs, not a timeout/rejection.
  assert.ok(exit, "actual child exit required");
  assert.equal(child.stdout.readableEnded, true);
  assert.equal(child.stderr.readableEnded, true);
  assert.equal(failure, undefined);
  assert.equal(Buffer.byteLength(stderr), 0, "strict child must have no discarded rejection/prose");
  let result;
  try { result = JSON.parse(stdout); } catch { assert.fail("invalid bounded child report"); }
  const numeric = new Set(["auth", "business", "networkAttempts", "records", "fixedErrors", "hookCalls", "unknownPaths", "methods", "workflows", "rejections", "getLengthErrors", "closedRequests", "getterCalls", "thenCalls"]);
  const boolean = new Set(["ok", "retainedWhilePending", "retainedAfterTimeout", "retainedAfterWrapper", "lateReceipt", "outsideOrdinaryConfiguration"]);
  const phases = ["registered", "returned", "observed", "adapter", "fulfilled"];
  assert.ok(result && !Array.isArray(result) && typeof result === "object", "invalid report shape");
  for (const [key, value] of Object.entries(result)) {
    const safe = numeric.has(key) ? Number.isInteger(value) && value >= 0 && value <= 1000
      : boolean.has(key) ? typeof value === "boolean"
      : key === "stage" ? value === scenario || value === "guard"
      : key === "node" ? value === process.version
      : key === "order" ? Array.isArray(value) && value.length <= 100 && value.every((v) => phases.includes(v))
      : false;
    assert.ok(safe, "nonpublic child report refused");
  }
  assert.deepEqual(exit, { code: 0, signal: null }, "child failed at " + (result.stage ?? "final checks"));
  assert.equal(result.ok, true);
  assert.equal(result.node, process.version);
  assert.equal(result.networkAttempts, 0);
  return result;
}

test("real SDK source is observed before Axios adapter entry and yields its actual receipt", async () => {
  const result = await runFixture("ordinary-one");
  assert.deepEqual(result.order, ["registered", "returned", "observed", "adapter", "fulfilled"]);
  assert.equal(result.business, 1);
  assert.equal(result.auth, 1);
});

test("17 actual SDK methods preserve response shapes and one invocation per observed source", async () => {
  const r = await runFixture("methods");
  assert.equal(r.methods, 17);
  assert.equal(r.business, 17);
  assert.equal(r.auth, 1);
});

test("real REST workflows use actual SDK methods and pre-registered request ownership", async () => {
  const r = await runFixture("rest-workflows");
  assert.equal(r.workflows, 16);
  assert.equal(r.methods, 17);
  assert.equal(r.records, 28);
  assert.equal(r.business, 28);
});

test("actual default token cache miss, hit and expired entry acquire exactly twice", async () => {
  const r = await runFixture("cache");
  assert.equal(r.auth, 2);
  assert.equal(r.business, 3);
});

test("early SDK rejection, missing path and Axios serialization failure are observed without business dispatch", async () => {
  const r = await runFixture("early-errors");
  assert.equal(r.rejections, 3);
  assert.equal(r.business, 0);
  assert.equal(r.auth, 0);
});

for (const scenario of ["token-missing", "token-business-error", "token-http-error"]) {
  test(`real REST ${scenario} is private and does not submit/retry business work`, async () => {
    const r = await runFixture(scenario);
    assert.equal(r.auth, 1);
    assert.equal(r.business, 0);
    assert.equal(r.records, 1);
    assert.equal(r.fixedErrors, 1);
  });
}

test("pending real token acquisition retains the registered operation before one eventual receipt", async () => {
  const r = await runFixture("pending-token");
  assert.equal(r.auth, 1);
  assert.equal(r.business, 1);
  assert.equal(r.retainedWhilePending, true);
});

test("real REST timeout does not settle/release the SDK original and preserves a late receipt without retry", async () => {
  const r = await runFixture("timeout-late-receipt");
  assert.equal(r.business, 1);
  assert.equal(r.fixedErrors, 1);
  assert.equal(r.retainedAfterTimeout, true);
  assert.equal(r.lateReceipt, true);
  assert.equal(r.records, 1);
});

test("late Axios adapter rejection remains private and is not retried", async () => {
  const r = await runFixture("late-http-error");
  assert.equal(r.business, 1);
  assert.equal(r.fixedErrors, 1);
  assert.equal(r.records, 1);
});

test("private ownRequest rejection does not settle the pending SDK original or erase its later receipt", async () => {
  const r = await runFixture("wrapper-reject-pending");
  assert.equal(r.business, 1);
  assert.equal(r.fixedErrors, 1);
  assert.equal(r.retainedAfterWrapper, true);
  assert.equal(r.lateReceipt, true);
  assert.equal(r.records, 1);
});

test("unsupported transform hook failure is sanitized rather than qualifying arbitrary hooks", async () => {
  const r = await runFixture("transform-error");
  assert.equal(r.business, 1);
  assert.equal(r.fixedErrors, 1);
  assert.equal(r.hookCalls, 1);
  assert.equal(r.outsideOrdinaryConfiguration, true);
});

test("actual HTTP adapter swallows FormData getLength failure and keeps source/physical fake receipts distinct", async () => {
  const r = await runFixture("http-transport");
  assert.equal(r.getLengthErrors, 2);
  assert.equal(r.auth, 1);
  assert.equal(r.business, 2);
  assert.equal(r.fixedErrors, 1);
  assert.equal(r.closedRequests, 3);
});

test("shared request hook mutation is outside ordinary configuration and can intercept auth", async () => {
  const r = await runFixture("unsupported-hook");
  assert.equal(r.hookCalls, 1);
  assert.equal(r.auth, 0);
  assert.equal(r.business, 0);
  assert.equal(r.outsideOrdinaryConfiguration, true);
});

test("mutable shared-cache thenable counterexample executes before outer observation and is unsupported", async () => {
  const r = await runFixture("unsupported-cache");
  assert.equal(r.getterCalls, 1);
  assert.equal(r.thenCalls, 1);
  assert.equal(r.business, 1);
  assert.equal(r.outsideOrdinaryConfiguration, true);
});

test("unknown SDK route is refused by the closed fake adapter with zero physical network", async () => {
  const r = await runFixture("unknown-route");
  assert.equal(r.unknownPaths, 1);
  assert.equal(r.business, 0);
});
