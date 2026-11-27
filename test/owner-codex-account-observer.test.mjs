import assert from "node:assert/strict";
import childProcess from "node:child_process";
import test from "node:test";

const loader = () => import("../src/owner-codex-account-observer.mjs").catch((error) => {
  if (error.code === "ERR_MODULE_NOT_FOUND" &&
      error.url?.endsWith("/owner-codex-account-observer.mjs")) return {};
  throw error;
});
const threadId = "01a1bf0c-ef92-7281-b395-fe3b3ceef02a";
const witness = {
  userIdSha256: "1".repeat(64),
  planType: "plus",
  workspaceId: "fixture-workspace",
  backendOrigin: "https://chatgpt.com",
};

async function fixture(t) {
  const { observeOwnerCodexAccount, observeOwnerCodexSelection } = await loader();
  assert.equal(typeof observeOwnerCodexAccount, "function");
  let current = true, identity = "2".repeat(64), checks = 0, onRead = () => {};
  const calls = [];
  const input = {
    threadId, workspacePath: "/fixture/project",
    assertBindingCurrent() {
      checks++;
      if (!current) throw Error("private binding detail");
    },
  };
  t.mock.method(childProcess, "execFileSync", (_exe, args) => {
    calls.push(args[1]);
    assert.deepEqual(args.slice(2, 4), [threadId, input.workspacePath]);
    assert.deepEqual(JSON.parse(args[5]), [
      { version: "0.170.0", sha256: "9248cfeebec9b4cc3034d5114caab10fbf426cbfa79dba410c5fa1b72762abd6" },
      { version: "0.171.0", sha256: "fc8d77cf7585aded2b9bc487dad29c4ee2f066123e4e76dd3b17653a8322ce42" },
      { version: "0.172.0", sha256: "f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6" },
    ]);
    return JSON.stringify({ identity });
  });
  t.mock.method(childProcess, "execFile", (_exe, args, options, callback) => {
    calls.push(args[1]);
    assert.equal(options.shell, false);
    const result = { identity, witness, ...(args[1] === "select" && {display:{email:"person@example.invalid",workspaceName:null}}) };
    queueMicrotask(() => {
      onRead(result);
      callback(result.launchError ?? null, JSON.stringify(result.envelope ?? result));
    });
  });
  return {
    async observe() { return observeOwnerCodexAccount(input); },
    async select() { return observeOwnerCodexSelection(input); },
    invalidate() { current = false; },
    replace() { identity = "3".repeat(64); },
    mutate(fn) { onRead = fn; },
    checks: () => checks,
    calls,
  };
}

test("owner witness is consumed once with the original binding and process", async (t) => {
  const f = await fixture(t);
  const result = await f.observe();
  assert.deepEqual(f.calls, ["inspect", "observe", "inspect"]);
  assert.deepEqual(Object.keys(result), ["consume"]);
  assert.deepEqual(result.consume(), witness);
  assert.equal(f.checks(), 3);
  assert.throws(() => result.consume(), { code: "OWNER_ACCOUNT_WITNESS_SPENT" });
});

test("owner witness refuses a binding retired while observing", async (t) => {
  const f = await fixture(t);
  f.mutate(() => f.invalidate());
  await assert.rejects(f.observe(), { code: "OWNER_ACCOUNT_BINDING_CHANGED" });
});

test("owner witness refuses a replaced process at consumption", async (t) => {
  const f = await fixture(t);
  const result = await f.observe();
  f.replace();
  assert.throws(() => result.consume(), { code: "OWNER_ACCOUNT_PROCESS_CHANGED" });
  assert.throws(() => result.consume(), { code: "OWNER_ACCOUNT_WITNESS_SPENT" });
});

test("owner witness refuses a missing plan and a foreign process in the response", async (t) => {
  const f = await fixture(t);
  f.mutate((result) => { const { planType: _, ...withoutPlan } = witness; result.witness = withoutPlan; });
  await assert.rejects(f.observe(), { code: "OWNER_ACCOUNT_OBSERVATION_INVALID" });
  f.mutate((result) => { result.identity = "4".repeat(64); });
  await assert.rejects(f.observe(), { code: "OWNER_ACCOUNT_PROCESS_CHANGED" });
});

test("owner witness is discarded at expiry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const result = await f.observe();
  t.mock.timers.tick(30_000);
  assert.throws(() => result.consume(), { code: "OWNER_ACCOUNT_WITNESS_SPENT" });
  assert.deepEqual(f.calls, ["inspect", "observe", "inspect"]);
});

test("owner witness exposes only safe stage and failure codes across the Orca error message", async (t) => {
  const f = await fixture(t);
  f.mutate((result) => {
    result.launchError = Object.assign(Error("secret native diagnostic"), { code: "EACCES" });
  });
  await assert.rejects(f.observe(), {
    code: "OWNER_ACCOUNT_HELPER_PERMISSION_DENIED",
    message: "Owner Codex account observation unavailable (observe/OWNER_ACCOUNT_HELPER_PERMISSION_DENIED)",
  });
  f.mutate((result) => {
    result.envelope = { error: "OWNER_ACCOUNT_ROUTE_UNAVAILABLE" };
  });
  await assert.rejects(f.observe(), {
    code: "OWNER_ACCOUNT_ROUTE_UNAVAILABLE",
    message: "Owner Codex account observation unavailable (observe/OWNER_ACCOUNT_ROUTE_UNAVAILABLE)",
  });
});

test("local selection displays the matched account and remote workspace separately from the ordinary witness", async t => {
  const f = await fixture(t);
  const chosen = (await f.select()).consume();
  assert.deepEqual(chosen.witness,witness);
  assert.deepEqual(chosen.display,{email:"person@example.invalid",workspaceName:null});
  assert.deepEqual(f.calls,["inspect","select","inspect","inspect"]);
  for (const display of [{email:"unidentified",workspaceName:null},
    {email:"person@example.invalid",workspaceName:"bad\u202ename"}, {email:"person@example.invalid"}]) {
    f.mutate(r=>{r.display=display});
    await assert.rejects(f.select(),{code:"OWNER_ACCOUNT_OBSERVATION_INVALID"});
  }
});
