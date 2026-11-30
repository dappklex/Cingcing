import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as processModule from "../src/context-process.mjs";
import { workerInteractiveFixture as fixture } from "./helpers/context-worker-interactive-fixture.mjs";

async function terminal(f, dispatchId, observationMs = 8000) {
  const deadline = performance.now() + observationMs;
  for (;;) {
    const s = await f.service.control("managedStatus", { dispatchId });
    if (
      ["completed", "failed", "uncertain", "rejected", "blocked"].includes(
        s.state,
      )
    )
      return s;
    if (performance.now() > deadline)
      throw Error(
        "bounded fixture terminal phase missing " + JSON.stringify(s),
      );
    await new Promise((r) => setTimeout(r, 10));
  }
}
test("real original worker consumes private source into one authenticated controller handle and two same-thread turns", async (t) => {
  const f = await fixture(t);
  await f.declare();
  const e = await f.enroll();
  const first = await f.dispatch(e.enrollmentId, "one", "first current input");
  const firstStatus = await terminal(f, first.dispatchId);
  assert.equal(firstStatus.state, "completed", JSON.stringify(firstStatus));
  const second = await f.dispatch(
    e.enrollmentId,
    "two",
    "second current input",
  );
  assert.equal((await terminal(f, second.dispatchId)).state, "completed");
  const frames = await f.trace(),
    methods = frames.map((x) => x.method),
    thread = methods.indexOf("thread/start");
  assert.equal(f.challenges.length, 1);
  assert.equal(frames.filter((x) => x.method === "thread/start").length, 1);
  assert.equal(frames.filter((x) => x.method === "turn/start").length, 2);
  assert.ok(methods.indexOf("account/read") < thread);
  assert.ok(methods.indexOf("mcpServerStatus/list") < thread);
  assert.equal(frames.filter((x) => x.params?.developerInstructions).length, 1);
  const turns = frames.filter((x) => x.method === "turn/start");
  assert.equal(turns[0].params.threadId, turns[1].params.threadId);
  assert.equal(JSON.stringify(turns[1]).includes("first current input"), false);
});
async function phase(f, method) {
  const end = performance.now() + 5000;
  while (!(await f.trace()).some((x) => x.method === method)) {
    if (performance.now() > end)
      throw Error("controlled private phase missing");
    await new Promise((r) => setTimeout(r, 10));
  }
}
test("default original worker has no declaration and refuses without opening a provider", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.enroll(), (e) => e.code === "policy_unavailable");
  assert.deepEqual(await f.trace(), []);
  const api = processModule.claimContextInteractiveAuthService(f.service);
  await assert.rejects(api.declare({}), (e) => e.outcome === "not_submitted");
  await assert.rejects(
    f.service.control("managedAuthDeclare", { ready: true }),
    (e) => e.outcome === "not_submitted",
  );
  assert.deepEqual(await f.trace(), []);
});
for (const mode of [
  "worker-config-foreign",
  "worker-inventory-foreign",
  "worker-wrong-account",
])
  test(
    "worker private source refuses " + mode + " before thread",
    async (t) => {
      const f = await fixture(t, mode);
      await f.declare();
      const e = await f.enroll(),
        d = await f.dispatch(e.enrollmentId, "one", "current input");
      const status = await terminal(f, d.dispatchId);
      assert.equal(status.state, "blocked");
      const frames = await f.trace();
      assert.equal(
        frames.some((x) => x.method === "thread/start"),
        false,
      );
      assert.equal(
        f.challenges.length,
        mode === "worker-config-foreign" ? 0 : 1,
      );
    },
  );
test("known auth cannot open thread before original parent challenge work completes", async (t) => {
  const { deferred } = await import("./helpers/managed-pilot-fixture.mjs");
  const pending = deferred();
  const f = await fixture(t, "worker-normal", {
    onChallenge(_v, base) {
      writeFileSync(
        join(base.workspace, ".interactive-user-verified"),
        "synthetic user completion",
      );
      return pending.promise;
    },
  });
  try {
    await f.declare();
    const e = await f.enroll(),
      d = await f.dispatch(e.enrollmentId, "one", "current");
    await phase(f, "account/read");
    assert.equal(
      (await f.trace()).some((x) => x.method === "thread/start"),
      false,
    );
    assert.equal(f.auth.status().retainedParentJobs, 1);
    pending.resolve();
    assert.equal((await terminal(f, d.dispatchId)).state, "completed");
    assert.equal(f.challenges.length, 1);
  } finally {
    pending.resolve();
  }
});
test("a conflicting repeat of the original challenge cannot reuse its nonce or release parent ownership", async (t) => {
  const { deferred } = await import("./helpers/managed-pilot-fixture.mjs");
  const pending = deferred();
  let child, challenge;
  const f = await fixture(t, "worker-normal", {
    observeWorker(value) {
      child = value;
      child.on("message", (m) => {
        if (
          m?.channel === "managed-interactive-auth-v1" &&
          m.action === "challenge"
        )
          challenge = m;
      });
    },
    onChallenge(_v, base) {
      writeFileSync(
        join(base.workspace, ".interactive-user-verified"),
        "synthetic completion",
      );
      return pending.promise;
    },
  });
  try {
    await f.declare();
    const e = await f.enroll(),
      d = await f.dispatch(e.enrollmentId, "one", "current");
    await phase(f, "account/read");
    child.emit("message", structuredClone(challenge));
    assert.equal(f.auth.status().closed, false);
    assert.equal(f.challenges.length, 1);
    child.emit("message", { ...challenge, userCode: "DIFFERENT-SYNTHETIC" });
    assert.equal(f.auth.status().closed, true);
    assert.equal(f.auth.status().retainedParentJobs, 1);
    pending.resolve();
    assert.notEqual((await terminal(f, d.dispatchId)).state, "completed");
    assert.equal(
      (await f.trace()).some((x) => x.method === "thread/start"),
      false,
    );
  } finally {
    pending.resolve();
  }
});
test("stop while parent source is pending remains responsive and joins actual child cleanup", async (t) => {
  const { deferred, flush } = await import(
    "./helpers/managed-pilot-fixture.mjs"
  );
  const pending = deferred();
  const f = await fixture(t, "worker-normal", {
    onChallenge(_v, base) {
      writeFileSync(
        join(base.workspace, ".interactive-user-verified"),
        "synthetic user completion",
      );
      return pending.promise;
    },
  });
  try {
    await f.declare();
    const e = await f.enroll(),
      d = await f.dispatch(e.enrollmentId, "one", "current");
    await phase(f, "account/read");
    assert.equal(
      (await f.service.control("managedStatus", { dispatchId: d.dispatchId }))
        .state,
      "admitted",
    );
    const started = performance.now(),
      stopped = await f.service.control("managedStop", {
        enrollmentId: e.enrollmentId,
        reason: "disabled",
      });
    assert.equal(stopped.state, "stopped");
    assert.ok(performance.now() - started < 3000);
    assert.equal(f.auth.status().retainedParentJobs, 1);
    assert.equal(
      (await f.trace()).some((x) => x.method === "thread/start"),
      false,
    );
    pending.resolve();
    await flush();
    assert.equal(
      (await f.trace()).some((x) => x.method === "thread/start"),
      false,
    );
  } finally {
    pending.resolve();
  }
});
test("original entry revoke during pending auth fences before ACK and does not queue behind provider", async (t) => {
  const f = await fixture(t, "worker-hold-login");
  await f.declare();
  const e = await f.enroll(),
    d = await f.dispatch(e.enrollmentId, "one", "current");
  await phase(f, "account/login/start");
  const start = performance.now();
  await f.relay.retire({ attachment: f.attachment, reason: "operator_stop" });
  assert.ok(performance.now() - start < 3000);
  assert.notEqual((await terminal(f, d.dispatchId)).state, "completed");
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
  await assert.rejects(f.dispatch(e.enrollmentId, "later", "late"), (e) =>
    ["authorization_revoked", "enrollment_disabled"].includes(e.code),
  );
});
test("stop while accepted fake model is pending does not await the model", async (t) => {
  const f = await fixture(t, "worker-hold-turn");
  await f.declare();
  const e = await f.enroll(),
    d = await f.dispatch(e.enrollmentId, "one", "current");
  await phase(f, "turn/start");
  const start = performance.now(),
    stopped = await f.service.control("managedStop", {
      enrollmentId: e.enrollmentId,
      reason: "disabled",
    });
  assert.equal(stopped.state, "stopped");
  assert.ok(performance.now() - start < 3000);
  assert.notEqual((await terminal(f, d.dispatchId)).state, "completed");
});
test("authority ABA retires the original declaration and cannot regrant it", async (t) => {
  const f = await fixture(t, "worker-hold-login");
  await f.declare();
  const e = await f.enroll(),
    d = await f.dispatch(e.enrollmentId, "one", "current");
  await phase(f, "account/login/start");
  await f.store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  await f.store.transact((s) => {
    s.projects[0].ownerId = "human";
  });
  await assert.rejects(f.declare(), (e) => e.code === "policy_unavailable");
  assert.notEqual((await terminal(f, d.dispatchId)).state, "completed");
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
});
test("same original declaration joins once, but reentrant local revoke prevents the actual initial post", async (t) => {
  const f = await fixture(t),
    api = processModule.claimContextInteractiveAuthService(f.service);
  let armed = true;
  f.setVerify(() => {
    if (!armed) return;
    armed = false;
    api.revoke(f.source);
  });
  await assert.rejects(
    f.declare(),
    (e) => e.code === "policy_unavailable" && e.outcome === "not_submitted",
  );
  await assert.rejects(f.declare(), (e) => e.code === "policy_unavailable");
  assert.deepEqual(await f.trace(), []);
});
test("foreign original service cannot consume a copied or differently owned source", async (t) => {
  const a = await fixture(t),
    b = await fixture(t);
  const api = processModule.claimContextInteractiveAuthService(a.service);
  await assert.rejects(
    api.declare(b.source),
    (e) => e.code === "policy_unavailable" && e.outcome === "not_submitted",
  );
  await assert.rejects(
    api.declare({ ...a.source }),
    (e) => e.code === "policy_unavailable",
  );
  assert.deepEqual(await a.trace(), []);
  const first = a.declare(),
    second = a.declare();
  await Promise.all([first, second]);
  const e = await a.enroll(),
    d = await a.dispatch(e.enrollmentId, "one", "current");
  assert.equal((await terminal(a, d.dispatchId)).state, "completed");
  assert.equal(a.challenges.length, 1);
});
test("original controller grant epoch is not renewed during slow authenticated open; declaration remains private", async (t) => {
  const frames = [];
  const f = await fixture(t, "worker-slow-open", {
    observeWorker(child) {
      child.on("message", (m) => {
        if (
          m?.channel === "managed-interactive-auth-v1" &&
          m.action === "challenge"
        )
          frames.push({
            runId: m.runId,
            grantDeadline: m.grantDeadline,
            seenAt: Date.now(),
          });
      });
    },
  });
  await f.declare();
  const e = await f.enroll(),
    before = Date.now(),
    d = await f.dispatch(e.enrollmentId, "one", "current");
  assert.equal((await terminal(f, d.dispatchId)).state, "completed");
  assert.equal(frames.length, 1);
  const c = frames[0];
  assert.ok(c.grantDeadline >= before + 900000);
  assert.ok(c.grantDeadline < c.seenAt + 900000 - 100);
  const { DatabaseSync } = await import("node:sqlite"),
    db = new DatabaseSync(join(f.base, "source.sqlite"));
  try {
    assert.equal(
      db.prepare("SELECT id FROM managed_launches").get().id,
      c.runId,
    );
    const dump = [
      "messages",
      "tasks",
      "managed_enrollments",
      "managed_dispatches",
      "managed_results",
      "session_events",
      "deliveries",
    ]
      .filter((name) =>
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
          )
          .get(name),
      )
      .map((name) => JSON.stringify(db.prepare("SELECT * FROM " + name).all()))
      .join("\n");
    for (const secret of [
      "SYNTHETIC-ONLY",
      "fixture@example.invalid",
      "fixture-workspace",
      "cli_auth_credentials_store",
      "CINGCING_CONTEXT_CAP_TOKEN",
    ])
      assert.equal(dump.includes(secret), false);
  } finally {
    db.close();
  }
});
for (const mode of ["raw", "poisoned"])
  test(
    "actual worker closes with parent source " +
      mode +
      " still retained, without a false Owner completion",
    async () => {
      const { spawn } = await import("node:child_process"),
        { realpath, rm } = await import("node:fs/promises"),
        { tmpdir } = await import("node:os"),
        { sep } = await import("node:path");
      const temp = await realpath(tmpdir()),
        child = spawn(
          process.execPath,
          [
            fileURLToPath(
              new URL(
                "./fixtures/context-worker-interactive-unknown.mjs",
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
              TMPDIR: temp,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      let bytes = 0,
        out = "",
        limited = false;
      const kill = () => {
          limited = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 250).unref();
        },
        timer = setTimeout(kill, 8000);
      child.stdout.on("data", (v) => {
        bytes += v.length;
        if (bytes > 16384) kill();
        else out += v;
      });
      child.stderr.on("data", (v) => {
        bytes += v.length;
        if (bytes > 16384) kill();
      });
      const result = await new Promise((resolve) => {
        child.once("error", () => {
          limited = true;
        });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(timer);
      let data;
      try {
        data = JSON.parse(out);
      } catch {
        assert.fail(
          "bounded worker source probe did not return fixed evidence",
        );
      }
      const base = await realpath(data.base);
      assert.ok(
        base.startsWith(temp + sep + "cingcing-pilot-local-") &&
          !base
            .slice((temp + sep + "cingcing-pilot-local-").length)
            .includes(sep),
      );
      try {
        assert.equal(limited, false);
        assert.deepEqual(result, { code: 0, signal: null });
        assert.equal(data.workerStopped, true);
        assert.equal(data.parentCleanup, "unconfirmed");
        assert.equal(data.calls, 1);
        assert.equal(data.thenCalls, 0);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );

for (const boundary of ["delayed-arrival", "owner-reentry"])
  test(`original worker challenge refuses expired auth at ${boundary}`, async (t) => {
    let child, captured, shifted;
    const f = await fixture(t, "worker-normal", {
      observeWorker(value) {
        child = value;
      },
      onChallenge() {},
    });
    await f.declare();
    const enrollment = await f.enroll();
    const realNow = Date.now,
      emit = child.emit;
    t.mock.method(Date, "now", () => shifted ?? realNow());
    t.mock.method(child, "emit", function (name, ...args) {
      const frame = args[0];
      if (
        name === "message" &&
        frame?.channel === "managed-interactive-auth-v1" &&
        frame.action === "challenge"
      ) {
        captured = frame;
        if (boundary === "delayed-arrival")
          shifted = frame.grantDeadline - 600000 + 60000;
        else
          f.setVerify(() => {
            shifted = frame.grantDeadline - 600000;
          });
      }
      return Reflect.apply(emit, this, [name, ...args]);
    });
    try {
      await f.dispatch(enrollment.enrollmentId, "deadline-source", "current");
      const deadline = performance.now() + 5000;
      while (!captured || (!f.challenges.length && !f.auth.status().closed)) {
        assert(
          performance.now() < deadline,
          "actual original worker challenge not observed",
        );
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(f.challenges.length, 0);
      assert.equal(f.auth.status().closed, true);
    } finally {
      f.auth.close();
      f.setVerify(() => {});
      t.mock.restoreAll();
    }
  });

test("parent completion permit rechecks auth cutoff after its own Owner callback", async (t) => {
  let child, cutoff, shifted;
  const f = await fixture(t, "worker-normal", {
    observeWorker(value) {
      child = value;
    },
    onChallenge(_value, base) {
      // Source completion/currentness runs synchronously. Retire time only in
      // the subsequent parent's receipt observer, through its actual Owner seam.
      queueMicrotask(() =>
        base.setVerify(() => {
          shifted = cutoff;
        }),
      );
    },
  });
  await f.declare();
  const enrollment = await f.enroll();
  const realNow = Date.now,
    emit = child.emit;
  t.mock.method(Date, "now", () => shifted ?? realNow());
  t.mock.method(child, "emit", function (name, ...args) {
    const frame = args[0];
    if (
      name === "message" &&
      frame?.channel === "managed-interactive-auth-v1" &&
      frame.action === "challenge"
    )
      cutoff = frame.grantDeadline - 600000;
    return Reflect.apply(emit, this, [name, ...args]);
  });
  try {
    await f.dispatch(enrollment.enrollmentId, "permit-deadline", "current");
    const deadline = performance.now() + 2000;
    while (!shifted && performance.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.challenges.length, 1);
    assert.equal(f.auth.status().closed, true);
  } finally {
    f.auth.close();
    f.setVerify(() => {});
    t.mock.restoreAll();
  }
});

async function restrictedFork(t, planType, dropReply, preloginProbe = false, challengeCallback, issuerPort) {
  const { stat, mkdtemp, rm, readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { tmpdir } = await import("node:os");
  const { CODEX_RESTRICTED_170_LAUNCH: launch } = await import(
    "../src/codex-restricted-app-server-profile.mjs"
  );
  const { createManagedCodexRestricted170PilotProfiles } = await import(
    "../src/managed-pilot-profile.mjs"
  );
  const { profileRecord } = await import("./helpers/managed-pilot-fixture.mjs");
  try {
    await stat(launch.executableIdentity.realpath);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    t.skip("verified read-only v5 image is detached");
    return;
  }
  const profiles = createManagedCodexRestricted170PilotProfiles({
    records: [
      profileRecord({
        providerVersion: launch.providerVersion,
        modelId: launch.modelId,
        authMethodId: launch.authMethodId,
        executableIdentity: launch.executableIdentity,
      }),
    ],
  });
  const scratch = await mkdtemp(join(tmpdir(), "cingcing-restricted-fixture-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const preload = new URL(
    preloginProbe ? "./fixtures/restricted-prelogin-probe.mjs" : "./fixtures/restricted-worker-provider.mjs",
    import.meta.url,
  );
  const trace = join(scratch, "rpc.jsonl");
  preload.searchParams.set("trace", trace);
  if (dropReply) preload.searchParams.set("dropReply", dropReply);
  let workerEntry;
  if (issuerPort) {
    preload.searchParams.set("issuerPort", String(issuerPort));
    if (process.env.CINGCING_TEST_R10_CONTROL === "1") {
      const original="/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r10/candidate/context-worker.mjs";
      const bytes=await readFile(original);
      assert.equal(createHash("sha256").update(bytes).digest("hex"),
        "71809046643601afbad5d83d91fcfbd05c61fb019f3e654958b021a645ffd796");
      workerEntry=join(scratch,"r10-context-worker.mjs");
      writeFileSync(workerEntry,bytes);
    }
  }
  const f = await fixture(t, "worker-restricted", {
    workerEntry,
    profiles,
    workerPreload: preload.href,
    onChallenge() {
      const verified = () => writeFileSync(trace + ".verified", "synthetic");
      if (challengeCallback) return challengeCallback(verified);
      verified();
    },
    accountSelection: {
      accountPredicate: {
        userIdSha256: createHash("sha256")
          .update("synthetic-user")
          .digest("hex"),
        workspaceId: "synthetic-workspace",
        backendOrigin: "https://fixture.invalid",
        planType,
      },
      startupInputs: {
        sourceCommit: launch.buildSourceCommit,
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
      },
    },
  });
  return {
    ...f,
    expireFixtureGrant: () => writeFileSync(trace + ".fire-timers", ""),
    async rpcTrace() {
      return (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse);
    },
  };
}

test("original v5 fork persists two completed receipts and joins both owned processes", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { stat } = await import("node:fs/promises");
  const f = await restrictedFork(t, "pro");
  if (!f) return;
  await f.declare();
  const e = await f.enroll();
  for (const source of ["one", "two"]) {
    const d = await f.dispatch(e.enrollmentId, source, "synthetic " + source);
    const s = await terminal(f, d.dispatchId);
    assert.equal(s.state, "completed", JSON.stringify(s));
  }
  const duplicate = await f.dispatch(e.enrollmentId, "two", "synthetic two");
  assert.equal((await terminal(f, duplicate.dispatchId)).state, "completed");
  const third = await f.dispatch(e.enrollmentId, "three", "synthetic three");
  assert.deepEqual(await terminal(f, third.dispatchId), {state:"blocked",code:"dispatch_budget"});
  const stopped = await f.service.control("managedStop", {
    enrollmentId: e.enrollmentId,
    reason: "disabled",
  });
  assert.equal(stopped.state, "stopped");
  assert.equal(f.challenges.length, 1);
  const rpc = await f.rpcTrace();
  assert.equal(rpc.filter((r) => r.method === "thread/start").length, 1);
  assert.equal(rpc.filter((r) => r.method === "turn/start").length, 2);
  await assert.rejects(stat(rpc[0].home), { code: "ENOENT" });
  const db = new DatabaseSync(join(f.base, "source.sqlite"), {
    readOnly: true,
  });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT capability_version FROM owned_sessions")
        .all()
        .map((r) => r.capability_version),
      ["codex-0.170.0-context-v1"],
    );
    const receipts = db.prepare(`
      SELECT d.source_key, t.provider_turn FROM managed_dispatches d
      JOIN managed_turns t ON t.task = d.task AND t.session = d.session
      JOIN managed_receipts r ON r.session = t.session AND r.turn_id = t.id AND r.receipt = t.terminal_receipt
      JOIN managed_outbox o ON o.turn_id = t.id AND o.conversation = t.conversation
      WHERE t.status = 'completed' AND o.status = 'pending' ORDER BY o.seq
    `).all();
    assert.deepEqual(receipts.map(r => [r.source_key, r.provider_turn]), [["one", "turn-1"], ["two", "turn-2"]]);
    assert.deepEqual(
      db
        .prepare(
          "SELECT role FROM managed_processes WHERE exit_receipt IS NOT NULL ORDER BY role",
        )
        .all()
        .map((r) => r.role),
      ["app-server", "probe"],
    );
  } finally {
    db.close();
  }
});

test("original fork refuses a changed subscription before thread or turn", async (t) => {
  const f = await restrictedFork(t, "plus");
  if (!f) return;
  await f.declare();
  const e = await f.enroll();
  const d = await f.dispatch(e.enrollmentId, "one", "synthetic");
  assert.equal((await terminal(f, d.dispatchId)).state, "blocked");
  const rpc = await f.rpcTrace();
  assert.equal(f.challenges.length, 1);
  assert.equal(rpc.filter((r) => r.method === "account/read").length, 1);
  assert.equal(
    rpc.some((r) => ["thread/start", "turn/start"].includes(r.method)),
    false,
  );
});

for (const method of ["account/login/start", "turn/start"]) {
  test(
    "lost restricted " + method + " receipt retains its original charge",
    async (t) => {
      const { DatabaseSync } = await import("node:sqlite");
      const f = await restrictedFork(t, "pro", method);
      if (!f) return;
      await f.declare();
      const e = await f.enroll();
      const d = await f.dispatch(e.enrollmentId, "one", "synthetic");
      const result = await terminal(f, d.dispatchId);
      assert.equal(
        result.state,
        method === "turn/start" ? "uncertain" : "blocked",
      );
      await assert.rejects(f.dispatch(e.enrollmentId, "one", "synthetic"), {
        code: "policy_unavailable",
        outcome: "not_submitted",
      });
      const rpc = await f.rpcTrace();
      assert.equal(rpc.filter((r) => r.method === method).length, 1);
      const db = new DatabaseSync(join(f.base, "source.sqlite"), {
        readOnly: true,
      });
      try {
        assert.equal(
          db
            .prepare(
              "SELECT count(*) n FROM managed_restricted_logins WHERE enrollment=? AND launch IS NOT NULL",
            )
            .get(e.enrollmentId).n,
          1,
        );
        assert.equal(
          db
            .prepare(
              "SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL",
            )
            .get().n,
          method === "turn/start" ? 1 : 0,
        );
      } finally {
        db.close();
      }
    },
  );
}

test("login intent rollback prevents the first login frame", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const f = await restrictedFork(t, "pro");
  if (!f) return;
  await f.declare();
  const e = await f.enroll();
  const db = new DatabaseSync(join(f.base, "source.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER fixture_no_login BEFORE INSERT ON managed_restricted_logins BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    );
    const d = await f.dispatch(e.enrollmentId, "one", "synthetic");
    assert.equal((await terminal(f, d.dispatchId)).state, "blocked");
    assert.equal(
      (await f.rpcTrace()).some((r) => r.method === "account/login/start"),
      false,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n,
      0,
    );
    assert.equal(f.challenges.length, 0);
  } finally {
    db.close();
  }
});

test("original restricted fork with the real binary admits the login intent only after native prelogin receipts", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const f = await restrictedFork(t, "pro", undefined, true);
  if (!f) return;
  await f.declare();
  const enrollment = await f.enroll();
  const dispatch = await f.dispatch(
    enrollment.enrollmentId,
    "offline-probe",
    "synthetic",
  );
  assert.deepEqual(await terminal(f, dispatch.dispatchId), {state:"blocked", code:"auth_login_start_write_unknown"});
  const trace = await f.rpcTrace();
  assert.deepEqual(
    trace.map((row) => row.method),
    [
      "initialize",
      "initialized",
      "config/read",
      "configRequirements/read",
      "withheld-login",
    ],
  );
  assert.equal(f.challenges.length, 0);
  const db = new DatabaseSync(join(f.base, "source.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM managed_restricted_logins WHERE enrollment=? AND launch IS NOT NULL",
        )
        .get(enrollment.enrollmentId).n,
      1,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM managed_turns").get().n, 0);
  } finally {
    db.close();
  }
});

for (const fault of [
  "invalid-timestamp",
  "extra-envelope",
  "active-remote",
  "timestamped-response",
  "foreign-environment",
  "foreign-base",
  "attributed-base",
]) {
  test(
    "restricted prelogin refuses " + fault + " before any login intent",
    async (t) => {
      const { DatabaseSync } = await import("node:sqlite");
      const f = await restrictedFork(t, "pro", fault, true);
      if (!f) return;
      await f.declare();
      const e = await f.enroll();
      const d = await f.dispatch(
        e.enrollmentId,
        "offline-negative",
        "synthetic",
      );
      assert.equal((await terminal(f, d.dispatchId)).state, "blocked");
      const rpc = await f.rpcTrace();
      assert.ok(rpc.some((r) => r.method === "initialize"));
      assert.equal(rpc.filter((r) => r.method === "fault-injected").length, 1);
      assert.equal(
        rpc.some((r) => r.method === "withheld-login"),
        false,
      );
      const db = new DatabaseSync(join(f.base, "source.sqlite"), {
        readOnly: true,
      });
      try {
        assert.equal(
          db.prepare("SELECT count(*) n FROM managed_restricted_logins").get()
            .n,
          0,
        );
        assert.equal(
          db.prepare("SELECT count(*) n FROM managed_turns").get().n,
          0,
        );
      } finally {
        db.close();
      }
    },
  );
}

for (const [mode, code, readAccount] of [
  ["invalid-pre-inventory", "auth_prethread_inventory_invalid", true],
  ["pre-inventory-rejected", "auth_prethread_inventory_rpc", true],
  ["thread-rejected", "auth_thread_start_rpc", true],
  ["invalid-thread", "auth_thread_start_contract", true],
  ["missing-thread-status", "auth_thread_inventory_invalid", true],
  ["native-poll-timeout", "auth_native_poll_timeout", false],
  ["native-poll-http", "auth_native_poll_http_failure", false],
  ["native-poll-rejected", "auth_native_poll_http_rejected", false],
  ["native-other", "auth_native_completion_failed", false],
  ["account/read", "auth_account_read_rpc_failed", true],
  ["account-read-rejected", "auth_account_read_rpc_rejected", true],
  ["account-read-deadline", "auth_account_read_deadline", true],
  ["wrong-workspace", "auth_workspace_witness_mismatch", true],
  ["missing-route", "auth_account_metadata_unavailable", true],
  ["mismatch", "auth_account_witness_mismatch", true],
  ["past-five", "auth_account_read_rpc_failed", true],
  ["grant-deadline", "auth_grant_deadline", false],
]) {
  test(
    "charged fork retains redacted authentication cause: " + mode,
    async (t) => {
      const { DatabaseSync } = await import("node:sqlite");
      const f = await restrictedFork(
        t,
        mode === "mismatch" ? "plus" : "pro",
        mode,
      );
      if (!f) return;
      await f.declare();
      const e = await f.enroll();
      const d = await f.dispatch(
        e.enrollmentId,
        "auth-diagnostic",
        "synthetic input",
      );
      const result = await terminal(f, d.dispatchId);
      assert.deepEqual(result, { state: "blocked", code });
      const rpc = await f.rpcTrace();
      assert.equal(
        rpc.filter((x) => x.method === "account/login/start").length,
        1,
      );
      assert.equal(
        rpc.some((x) => x.method === "account/read"),
        readAccount,
      );
      assert.equal(
        rpc.some((x) => x.method === "turn/start"),
        false,
      );
      const db = new DatabaseSync(join(f.base, "source.sqlite"), {
        readOnly: true,
      });
      try {
        assert.equal(
          db
            .prepare("SELECT code FROM managed_dispatches WHERE id=?")
            .get(d.dispatchId).code,
          code,
        );
        assert.equal(
          db.prepare("SELECT count(*) n FROM managed_restricted_logins").get()
            .n,
          1,
        );
        assert.equal(
          db.prepare("SELECT count(*) n FROM managed_turns").get().n,
          0,
        );
      } finally {
        db.close();
      }
    },
  );
}

test("original parent auth-source revoke remains distinct from a native login rejection", async (t) => {
  const f = await restrictedFork(t, "pro", undefined, false, () => {});
  if (!f) return;
  await f.declare();
  const e = await f.enroll();
  const d = await f.dispatch(e.enrollmentId, "parent-revoked", "synthetic");
  const until = performance.now() + 5000;
  while (f.challenges.length === 0) {
    if (performance.now() > until) throw Error("missing synthetic challenge");
    await new Promise((r) => setTimeout(r, 10));
  }
  processModule.claimContextInteractiveAuthService(f.service).revoke(f.source);
  assert.deepEqual(await terminal(f, d.dispatchId), {
    state: "blocked",
    code: "auth_parent_source_revoked",
  });
  const rpc = await f.rpcTrace();
  assert.equal(rpc.filter((r) => r.method === "account/login/start").length, 1);
  assert.equal(
    rpc.some((r) => r.method === "account/read" || r.method === "turn/start"),
    false,
  );
});

test("original executor grant timer retains a charged opening deadline", async (t) => {
  const f = await restrictedFork(t, "pro", "grant-timers", false, () => {});
  if (!f) return;
  await f.declare();
  const e = await f.enroll(),
    d = await f.dispatch(e.enrollmentId, "grant-timer", "synthetic");
  const until = performance.now() + 5000;
  while (!f.challenges.length && performance.now() < until)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.challenges.length, 1);
  f.expireFixtureGrant();
  assert.deepEqual(await terminal(f, d.dispatchId), {
    state: "blocked",
    code: "auth_grant_deadline",
  });
  assert.equal(
    (await f.rpcTrace()).some((x) => x.method === "turn/start"),
    false,
  );
});

test("a verified account still waiting on the original parent receipt cannot outlive the grant", async (t) => {
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const f = await restrictedFork(
    t,
    "pro",
    "parent-cutoff",
    false,
    (verified) => {
      verified();
      return hold;
    },
  );
  if (!f) return;
  try {
    await f.declare();
    const e = await f.enroll(),
      d = await f.dispatch(
        e.enrollmentId,
        "held-original-receipt",
        "synthetic",
      );
    assert.deepEqual(await terminal(f, d.dispatchId), {
      state: "blocked",
      code: "auth_parent_receipt_at_grant_deadline",
    });
    const rpc = await f.rpcTrace();
    assert.equal(rpc.filter((r) => r.method === "account/read").length, 1);
    assert.equal(
      rpc.some((r) => r.method === "thread/start"),
      false,
    );
  } finally {
    release();
  }
});

for (const mode of ["warning-unrecognized", "warning-repeated", "usage-negative", "usage-foreign-turn"]) {
  test("restricted native turn metadata refuses " + mode, { timeout: 18000 }, async t => {
    const f = await restrictedFork(t, "pro", mode);
    if (!f) return;
    await f.declare();
    const enrollment = await f.enroll();
    const d = await f.dispatch(enrollment.enrollmentId, "fixture-one", "synthetic");
    assert.equal((await terminal(f, d.dispatchId)).state, "uncertain");
    const { DatabaseSync } = await import("node:sqlite");
    const sql = new DatabaseSync(join(f.base, "source.sqlite"), { readOnly: true });
    try {
      assert.equal(sql.prepare("SELECT count(*) n FROM managed_turns WHERE submission_id IS NOT NULL").get().n, 1);
      assert.equal(sql.prepare("SELECT count(*) n FROM managed_outbox").get().n, 0);
    } finally {
      sql.close();
    }
    assert.equal((await f.rpcTrace()).filter(r => r.method === "turn/start").length, 1);
  });
}

for (const [mode, originalCode, fixedCode, nativeError] of [
  ["issued","auth_charged_open_failed","auth_login_start_challenge_invalid",null],
  ["lost","auth_login_start_rpc_failed","auth_login_start_transport_lost",null],
  ["withhold","auth_login_start_rpc_failed","auth_login_start_rpc_timeout",undefined],
  ["403","auth_login_start_rpc_rejected","auth_login_start_http_403",-32603],
  ["lost-negative","auth_login_start_rpc_failed","auth_login_start_transport_lost",-32603],
  ["400","auth_login_start_rpc_rejected","auth_login_start_http_4xx",-32603],
  ["429","auth_login_start_rpc_rejected","auth_login_start_http_429",-32603],
  ["corrupt","auth_login_start_rpc_rejected","auth_login_start_reply_invalid",null],
  ["404","auth_login_start_rpc_rejected","auth_login_start_device_unavailable",-32600],
  ["503","auth_login_start_rpc_rejected","auth_login_start_http_5xx",-32603],
  ["bad-json","auth_login_start_rpc_rejected","auth_login_start_rpc_rejected",-32603],
]) {
  test("restricted native device issuer boundary: " + mode, {timeout:24000}, async t => {
    const { createServer } = await import("node:http");
    const { DatabaseSync } = await import("node:sqlite");
    let userCodeRequests = 0;
    const server = createServer((req,res) => {
      req.resume();
      assert.equal(req.method,"POST");
      if (req.url === "/api/accounts/deviceauth/token") return; // Never authorize this synthetic code.
      assert.equal(req.url,"/api/accounts/deviceauth/usercode");
      userCodeRequests++;
      assert.equal(userCodeRequests,1);
      if (mode === "withhold") return;
      if (mode === "bad-json") return res.end("{}");
      if (["400","403","404","429","503","lost-negative"].includes(mode)) {
        res.writeHead(mode === "lost-negative" ? 403 : Number(mode));
        return res.end("synthetic upstream error");
      }
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({device_auth_id:"fixture",user_code:"FIXTURE-ONLY",interval:"30"}));
    });
    await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
    t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
    const f = await restrictedFork(t,"pro","issuer-"+mode,true,undefined,server.address().port);
    if (!f) return;
    await f.declare();
    const e = await f.enroll();
    const d = await f.dispatch(e.enrollmentId,"isolated-"+mode,"synthetic");
    // The withhold case deliberately spans the unchanged ten-second stdio RPC timer.
    const outcome = await terminal(f,d.dispatchId,mode==="withhold" ? 15000 : 8000);
    const trace = await f.rpcTrace();
    const reply = trace.filter(f=>f.method==="native-login-reply");
    assert.equal(reply.length,nativeError===undefined ? 0 : 1);
    if (reply.length) {
      assert.equal(reply[0].rpcError,nativeError);
      assert.equal(reply[0].issued,["issued","lost","corrupt"].includes(mode));
    }
    assert.equal(userCodeRequests,1);
    assert.equal(f.challenges.length,0);
    assert.equal(trace.filter(f=>f.method==="account/login/start").length,1);
    const code=process.env.CINGCING_TEST_R10_CONTROL==="1" ? originalCode : fixedCode;
    assert.deepEqual(outcome,{state:"blocked",code});
    const db=new DatabaseSync(join(f.base,"source.sqlite"),{readOnly:true});
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM managed_restricted_logins").get().n,1);
      assert.equal(db.prepare("SELECT count(*) n FROM managed_turns").get().n,0);
      assert.equal(db.prepare("SELECT code FROM managed_dispatches WHERE id=?").get(d.dispatchId).code,code);
    } finally { db.close(); }
  });
}
