import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as processModule from "../src/context-process.mjs";
import { workerInteractiveFixture as fixture } from "./helpers/context-worker-interactive-fixture.mjs";

async function terminal(f, dispatchId) {
  const deadline = performance.now() + 8000;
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
