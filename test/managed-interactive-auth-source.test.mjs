import test from "node:test";
import assert from "node:assert/strict";
import * as relayModule from "../src/managed-authority-relay.mjs";
import * as sourceModule from "../src/managed-interactive-auth-source.mjs";
import { interactiveSourceFixture } from "./helpers/managed-interactive-auth-fixture.mjs";
import { deferred, flush } from "./helpers/managed-pilot-fixture.mjs";
const runId = "11111111-1111-4111-8111-111111111111",
  loginId = "22222222-2222-4222-8222-222222222222";
const challenge = {
  runId,
  loginId,
  verificationUrl: "https://auth.openai.com/codex/device",
  userCode: "SYNTHETIC-ONLY",
};
function make(f, patch = {}) {
  const source = sourceModule.createManagedInteractiveAuthSource({
    ...f.options,
    ...patch,
  });
  const port = sourceModule.claimManagedInteractiveAuthSource({
    source,
    service: f.service,
  });
  f.sources.add(port);
  return { source, port };
}
test("auth profile helper captures the actual immutable A1 profile with exact original parent/fork association", async (t) => {
  const f = await interactiveSourceFixture(t),
    input = {
      relay: f.relay,
      attachment: f.attachment,
      service: f.service,
      owner: f.owner,
      domain: f.domain,
    };
  const value = relayModule.claimManagedAuthorityInteractiveProfile(input);
  assert.equal(value.profile, f.profiles.get("profile"));
  assert.equal(
    value.attachment,
    relayModule.claimManagedAuthorityAttachment({
      relay: f.relay,
      attachment: f.attachment,
      service: f.service,
    }),
  );
  for (const key of ["relay", "attachment", "service", "owner", "domain"])
    assert.throws(
      () =>
        relayModule.claimManagedAuthorityInteractiveProfile({
          ...input,
          [key]: {},
        }),
      { code: "AUTHORITY_CHANGED" },
    );
  let reads = 0;
  const bad = { ...input };
  Object.defineProperty(bad, "owner", {
    get() {
      reads++;
      throw Error("must not run");
    },
    enumerable: true,
  });
  assert.throws(
    () => relayModule.claimManagedAuthorityInteractiveProfile(bad),
    { code: "AUTHORITY_CHANGED" },
  );
  assert.equal(reads, 0);
  await f.relay.retire({ attachment: f.attachment, reason: "operator_stop" });
  assert.throws(
    () => relayModule.claimManagedAuthorityInteractiveProfile(input),
    { code: "AUTHORITY_CHANGED" },
  );
});
test("private declaration captures source data, not readiness or parent Owner", async (t) => {
  const f = await interactiveSourceFixture(t),
    { source, port } = make(f),
    d = port.declaration;
  assert.deepEqual(Reflect.ownKeys(source), []);
  assert.ok(Object.isFrozen(d));
  assert.equal(d.profile, f.profiles.get("profile"));
  assert.equal(d.binding.authorizationVersion, 3);
  assert.equal(d.profile.profileId, "profile");
  assert.equal(d.productionEligibility, undefined);
  assert.equal("owner" in d, false);
  assert.equal("domain" in d, false);
  assert.equal("onChallenge" in d, false);
  assert.throws(
    () =>
      sourceModule.claimManagedInteractiveAuthSource({
        source: { ...source },
        service: f.service,
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  assert.throws(
    () =>
      sourceModule.claimManagedInteractiveAuthSource({
        source,
        service: { ...f.service },
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  assert.equal(port.status().productionEligibility, "unqualified");
  f.options.accountPredicate.email = "foreign";
  assert.equal(d.accountPredicate.email, "fixture@example.invalid");
  port.assertCurrent();
  await f.store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  await f.store.transact((s) => {
    s.projects[0].ownerId = "human";
  });
  assert.throws(() => port.assertCurrent(), {
    code: "AUTH_SOURCE_UNAVAILABLE",
  });
});
const observed = (p) => ({
  requiresOpenaiAuth: true,
  account: { type: "chatgpt", ...p },
});
test("account selection is exact, explicit and bounded; absent/ambiguous/default matching refuses", async (t) => {
  const f = await interactiveSourceFixture(t),
    p = f.options.accountPredicate;
  sourceModule.assertManagedInteractiveAccountSelection({
    predicate: p,
    account: observed(p),
  });
  for (const patch of [
    { email: "fixture@example.invalid.other" },
    { email: null },
    { planType: "unknown" },
    { planType: "business" },
    { workspaceName: "other" },
  ])
    assert.throws(
      () =>
        sourceModule.assertManagedInteractiveAccountSelection({
          predicate: p,
          account: observed({ ...p, ...patch }),
        }),
      { code: "AUTH_SOURCE_UNAVAILABLE" },
    );
  for (const key of Object.keys(p)) {
    const a = observed(p);
    delete a.account[key];
    assert.throws(
      () =>
        sourceModule.assertManagedInteractiveAccountSelection({
          predicate: p,
          account: a,
        }),
      { code: "AUTH_SOURCE_UNAVAILABLE" },
    );
  }
  for (const accountPredicate of [
    {},
    { email: p.email, planType: p.planType },
    { ...p, planType: "unknown" },
    { ...p, planType: "invented" },
    { ...p, email: null },
    { ...p, email: "x".repeat(513) },
    { ...p, accountId: "invented" },
  ])
    assert.throws(
      () =>
        sourceModule.createManagedInteractiveAuthSource({
          ...f.options,
          accountPredicate,
        }),
      { code: "AUTH_SOURCE_UNAVAILABLE" },
    );
  const literalNull = { ...p, workspaceName: null };
  sourceModule.assertManagedInteractiveAccountSelection({
    predicate: literalNull,
    account: observed(literalNull),
  });
  const absent = observed(literalNull);
  delete absent.account.workspaceName;
  assert.throws(
    () =>
      sourceModule.assertManagedInteractiveAccountSelection({
        predicate: literalNull,
        account: absent,
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  const { port } = make(f);
  port.assertAccount(observed(p));
});
test("constructor and account inputs reject accessors/Proxies without executing caller traps", async (t) => {
  const f = await interactiveSourceFixture(t);
  let reads = 0;
  for (const key of Object.keys(f.options)) {
    const v = { ...f.options };
    Object.defineProperty(v, key, {
      get() {
        reads++;
        throw Error("must not call");
      },
      enumerable: true,
    });
    assert.throws(() => sourceModule.createManagedInteractiveAuthSource(v), {
      code: "AUTH_SOURCE_UNAVAILABLE",
    });
  }
  const v = new Proxy(f.options, {
    getOwnPropertyDescriptor() {
      reads++;
      throw Error("must not call");
    },
  });
  assert.throws(() => sourceModule.createManagedInteractiveAuthSource(v), {
    code: "AUTH_SOURCE_UNAVAILABLE",
  });
  const a = observed(f.options.accountPredicate);
  Object.defineProperty(a.account, "email", {
    get() {
      reads++;
      throw Error("must not call");
    },
    enumerable: true,
  });
  assert.throws(
    () =>
      sourceModule.assertManagedInteractiveAccountSelection({
        predicate: f.options.accountPredicate,
        account: a,
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  assert.equal(reads, 0);
});
test("one original run/deadline and one login correlate the private challenge; duplicate never reinvokes", async (t) => {
  const f = await interactiveSourceFixture(t);
  let calls = 0;
  const { port } = make(f, {
      onChallenge(v) {
        calls++;
        assert.deepEqual(v, challenge);
        assert.ok(Object.isFrozen(v));
      },
    }),
    deadline = Date.now() + 899000;
  port.beginRun({ runId, grantDeadline: deadline });
  port.beginRun({ runId, grantDeadline: deadline });
  assert.throws(
    () => port.beginRun({ runId: "other", grantDeadline: deadline }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  assert.throws(() => port.beginRun({ runId, grantDeadline: deadline + 1 }), {
    code: "AUTH_SOURCE_UNAVAILABLE",
  });
  const request = port.challenge(challenge);
  await request.decision;
  await request.completion;
  assert.equal(port.challenge({ ...challenge }), request);
  assert.equal(calls, 1);
  assert.throws(
    () => port.challenge({ ...challenge, userCode: "CONFLICTING-SYNTHETIC" }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  assert.equal(calls, 1);
  assert.equal(port.status().closed, true);
});
test("pending original callback survives local fence and physical fork stop; late void only completes original work", async (t) => {
  const f = await interactiveSourceFixture(t),
    pending = deferred();
  let calls = 0;
  const { port } = make(f, {
    onChallenge() {
      calls++;
      return pending.promise;
    },
  });
  port.beginRun({ runId, grantDeadline: Date.now() + 899000 });
  const request = port.challenge(challenge),
    rejected = assert.rejects(request.decision, {
      code: "AUTH_SOURCE_UNAVAILABLE",
    });
  let done = false;
  request.completion.then(() => {
    done = true;
  });
  port.close();
  await rejected;
  await f.relay.close();
  await flush();
  assert.equal(done, false);
  assert.equal(port.status().retainedParentJobs, 1);
  assert.equal(port.status().parentCleanup, "unconfirmed");
  pending.resolve();
  await request.completion;
  await flush();
  assert.equal(port.status().parentCleanup, "confirmed");
  assert.equal(calls, 1);
  assert.throws(
    () => port.beginRun({ runId, grantDeadline: Date.now() + 900000 }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
});
test("callback reentry cannot acknowledge delivery past source retirement", async (t) => {
  const f = await interactiveSourceFixture(t);
  let port;
  ({ port } = make(f, {
    onChallenge() {
      port.close();
    },
  }));
  port.beginRun({ runId, grantDeadline: Date.now() + 899000 });
  const request = port.challenge(challenge);
  await assert.rejects(request.decision, { code: "AUTH_SOURCE_UNAVAILABLE" });
  await request.completion;
  assert.equal(port.status().parentCleanup, "confirmed");
});
test("foreign or malformed challenge correlation never invokes callback", async (t) => {
  const f = await interactiveSourceFixture(t);
  let calls = 0;
  const { port } = make(f, {
    onChallenge() {
      calls++;
    },
  });
  assert.throws(() => port.challenge(challenge), {
    code: "AUTH_SOURCE_UNAVAILABLE",
  });
  port.beginRun({ runId, grantDeadline: Date.now() + 899000 });
  for (const patch of [
    { runId: "foreign" },
    { loginId: "missing" },
    { verificationUrl: "https://other.invalid" },
    { userCode: "" },
    { userCode: "x".repeat(257) },
    { token: "unrequested" },
  ])
    assert.throws(() => port.challenge({ ...challenge, ...patch }), {
      code: "AUTH_SOURCE_UNAVAILABLE",
    });
  assert.equal(calls, 0);
  await port.challenge(challenge).decision;
  assert.equal(calls, 1);
});
test("construction reentry cannot reserve a second source from one original attachment", async (t) => {
  const f = await interactiveSourceFixture(t);
  let attempted = false;
  f.setVerify(() => {
    if (attempted) return;
    attempted = true;
    assert.throws(
      () => sourceModule.createManagedInteractiveAuthSource(f.options),
      { code: "AUTH_SOURCE_UNAVAILABLE" },
    );
  });
  const { port } = make(f);
  assert.equal(attempted, true);
  port.assertCurrent();
  assert.throws(
    () => sourceModule.createManagedInteractiveAuthSource(f.options),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
});
test("profile helper captures original argument references before Owner callback replaces accessors", async (t) => {
  const f = await interactiveSourceFixture(t),
    input = {
      relay: f.relay,
      attachment: f.attachment,
      service: f.service,
      owner: f.owner,
      domain: f.domain,
    };
  let armed = true,
    reads = 0;
  f.setVerify(() => {
    if (!armed) return;
    armed = false;
    Object.defineProperty(input, "domain", {
      get() {
        reads++;
        throw Error("late getter must not run");
      },
      enumerable: true,
    });
  });
  const result = relayModule.claimManagedAuthorityInteractiveProfile(input);
  assert.equal(result.profile, f.profiles.get("profile"));
  assert.equal(reads, 0);
});
test("beginRun captures the original ID and deadline before current-authority callback reentry", async (t) => {
  const f = await interactiveSourceFixture(t),
    { port } = make(f),
    input = { runId, grantDeadline: Date.now() + 899000 };
  const saved = { ...input };
  let armed = true,
    reads = 0;
  f.setVerify(() => {
    if (!armed) return;
    armed = false;
    Object.defineProperty(input, "runId", {
      get() {
        reads++;
        throw Error("late getter must not run");
      },
      enumerable: true,
    });
  });
  port.beginRun(input);
  port.beginRun(saved);
  await port.challenge(challenge).decision;
  assert.equal(reads, 0);
});
test("predicate plan selection matches frozen 0.167 wire enum and refuses unknown", async () => {
  const { readFile } = await import("node:fs/promises");
  const wire = JSON.parse(
    await readFile(
      new URL("./fixtures/codex-0.167.0-auth-contract.json", import.meta.url),
      "utf8",
    ),
  );
  const plans =
    wire.entries["response:account/read"].schema.definitions.PlanType.enum;
  assert.ok(plans.length > 10);
  for (const planType of plans) {
    const p = {
      email: "fixture@example.invalid",
      planType,
      workspaceName: null,
    };
    const fn = () =>
      sourceModule.assertManagedInteractiveAccountSelection({
        predicate: p,
        account: observed(p),
      });
    if (planType === "unknown")
      assert.throws(fn, { code: "AUTH_SOURCE_UNAVAILABLE" });
    else assert.doesNotThrow(fn);
  }
});
test("copied and foreign-module source brands cannot supply a parent declaration", async (t) => {
  const f = await interactiveSourceFixture(t),
    { source } = make(f),
    foreign = await import(
      "../src/managed-interactive-auth-source.mjs?foreign-producer"
    );
  assert.throws(
    () =>
      foreign.claimManagedInteractiveAuthSource({ source, service: f.service }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
});
test("pending job is registered before Owner retention callback and no sink runs after reentry fence", async (t) => {
  const f = await interactiveSourceFixture(t);
  let calls = 0;
  const { port } = make(f, {
    onChallenge() {
      calls++;
    },
  });
  port.beginRun({ runId, grantDeadline: Date.now() + 899000 });
  f.setVerify(() => {
    if (port.status().retainedParentJobs === 1) port.close();
  });
  const job = port.challenge(challenge);
  await assert.rejects(job.decision, { code: "AUTH_SOURCE_UNAVAILABLE" });
  await job.completion;
  assert.equal(calls, 0);
  assert.equal(port.status().parentCleanup, "confirmed");
});
for (const mode of ["poisoned", "reject", "raw-thenable", "raw-fulfilled"])
  test(
    "standalone unsupported parent source " +
      mode +
      " retains original without global swallowing",
    async () => {
      const { spawn } = await import("node:child_process"),
        { fileURLToPath } = await import("node:url"),
        { rm, realpath } = await import("node:fs/promises"),
        { tmpdir } = await import("node:os"),
        { sep } = await import("node:path");
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL(
              "./fixtures/managed-interactive-source-probe.mjs",
              import.meta.url,
            ),
          ),
          mode,
        ],
        {
          shell: false,
          env: {
            PATH: "/opt/homebrew/bin:/usr/bin:/bin",
            LANG: "C.UTF-8",
            TMPDIR: await realpath(tmpdir()),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let total = 0,
        output = "",
        limited = false;
      const stop = () => {
        limited = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 250).unref();
      };
      const timer = setTimeout(stop, 8000);
      child.stdout.on("data", (v) => {
        total += v.length;
        if (total > 16384) stop();
        else output += v;
      });
      child.stderr.on("data", (v) => {
        total += v.length;
        if (total > 16384) stop();
      });
      const result = await new Promise((resolve) => {
        child.once("error", () => {
          limited = true;
        });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(timer);
      let packet;
      try {
        packet = JSON.parse(output);
      } catch {
        assert.fail("bounded source probe did not return fixed evidence");
      }
      const prefix = (await realpath(tmpdir())) + sep + "cingcing-pilot-local-";
      const canonicalBase = await realpath(packet.base);
      assert.ok(
        typeof packet.base === "string" &&
          canonicalBase.startsWith(prefix) &&
          !canonicalBase.slice(prefix.length).includes(sep),
      );
      try {
        assert.equal(limited, false);
        assert.deepEqual(result, { code: 0, signal: null });
        assert.equal(packet.parentCleanup, "unconfirmed");
        assert.equal(packet.retainedParentJobs, 1);
        assert.equal(packet.calls, 1);
        assert.equal(packet.thenCalls, 0);
      } finally {
        await rm(packet.base, { recursive: true, force: true });
      }
    },
  );
test("currentness rechecks original deadline after the final Owner callback", async (t) => {
  const f = await interactiveSourceFixture(t),
    { port } = make(f),
    deadline = Date.now() + 30;
  port.beginRun({ runId, grantDeadline: deadline });
  let armed = true;
  f.setVerify(() => {
    if (!armed) return;
    armed = false;
    const limit = performance.now() + 250;
    while (Date.now() < deadline && performance.now() < limit) {}
  });
  assert.throws(() => port.assertCurrent(), {
    code: "AUTH_SOURCE_UNAVAILABLE",
  });
  assert.equal(port.status().closed, true);
});

for (const phase of ["arrival", "owner-reentry", "completion"])
  test(`original five-minute auth deadline fences ${phase} without extending the grant`, async (t) => {
    const f = await interactiveSourceFixture(t);
    let now = Date.now(),
      calls = 0;
    const start = now,
      pending = deferred();
    const { port } = make(f, {
      onChallenge() {
        calls++;
        return pending.promise;
      },
    });
    port.beginRun({ runId, grantDeadline: start + 900000 });
    now = Date.now();
    t.mock.method(Date, "now", () => now);
    let job;
    try {
      if (phase === "arrival") now = start + 360000;
      if (phase === "owner-reentry")
        f.setVerify(() => {
          now = start + 300000;
        });
      if (phase === "completion") {
        job = port.challenge(challenge);
        assert.equal(calls, 1);
        assert.equal(port.status().retainedParentJobs, 1);
        now = start + 300000;
        pending.resolve();
        await job.completion;
        await assert.rejects(job.decision, { code: "AUTH_SOURCE_UNAVAILABLE" });
        assert.equal(port.status().retainedParentJobs, 0);
      } else {
        try {
          job = port.challenge(challenge);
        } catch (e) {
          assert.equal(e.code, "AUTH_SOURCE_UNAVAILABLE");
        }
        pending.resolve();
        if (job) await job.completion;
        assert.equal(calls, 0);
      }
    } finally {
      pending.resolve();
      f.setVerify(() => {});
      t.mock.restoreAll();
    }
  });
