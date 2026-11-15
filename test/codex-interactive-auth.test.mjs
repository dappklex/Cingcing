import test from "node:test";
import assert from "node:assert/strict";
import * as assembly from "../src/codex-interactive-auth.mjs";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Store } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import {
  createManagedAuthorityRelay,
  createManagedAuthorityRelayHook,
} from "../src/managed-authority-relay.mjs";
import { startContextProcess } from "../src/context-process.mjs";
import { createManagedProcessRegistry } from "../src/managed-process-registry.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  createPilotFixture,
  profileRecord,
} from "./helpers/managed-pilot-fixture.mjs";
import { clock } from "./fixtures/codex-device-auth.mjs";
import cp from "node:child_process";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const executable = fileURLToPath(
  new URL("./fixtures/codex-interactive-app-server.mjs", import.meta.url),
);
const childFixture = fileURLToPath(
  new URL("./fixtures/managed-authority-child.mjs", import.meta.url),
);
async function fixture(t, mode = "normal", patch = {}, executableSha256) {
  let baseCleanup, relay, session, control, service;
  const f = await createPilotFixture(
    {
      diagnostic: (x) => t.diagnostic(x),
      after: (fn) => {
        baseCleanup = fn;
      },
    },
    { make: false },
  );
  const store = new Store(join(f.base, "relay.json"), {
    beforeCommit: createManagedAuthorityRelayHook(),
  });
  await store.load();
  await store.transact((s) => s.projects.push(f.store.snapshot().projects[0]));
  const tracker = createAuthorityTracker(store);
  const profiles = createManagedPilotProfiles({
    records: [
      profileRecord({
        executableIdentity: {
          realpath: executable,
          sha256:
            executableSha256 ??
            createHash("sha256")
              .update(await readFile(executable))
              .digest("hex"),
        },
      }),
    ],
  });
  const approvals = f.make({
    store,
    tracker,
    profiles,
    retire: (p) =>
      relay?.retireApproval({ approvalId: p.approvalId, reason: "revoked" }),
  });
  const fork = cp.fork;
  t.mock.method(cp, "fork", (_path, args, opts) =>
    fork(childFixture, args, opts),
  );
  syncBuiltinESMExports();
  try {
    service = await startContextProcess({
      databasePath: join(f.base, "child.sqlite"),
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  relay = createManagedAuthorityRelay({
    store,
    tracker,
    owner: f.owner,
    domain: f.domain,
    approvals,
    service,
  });
  const attachment = await relay.attach({
    approvalProof: approvals.capture({ approvalId: "approval" }),
    authorizationVersion: 3,
  });
  const db = new ConversationStore(join(f.base, "registry.sqlite"));
  db.registerAgent({ projectId: "p", agentId: "owner" });
  db.registerChannel({
    projectId: "p",
    channelId: "private:chat",
    kind: "private",
    mainAgentId: "owner",
  });
  const ledger = db.managedExecutorState({ runtimeOwner: "runtime" });
  const { enrollmentId } = ledger.enroll({
    scope: f.record.scope,
    approvalId: "approval",
    authorizationVersion: 3,
    workspacePath: f.workspace,
    providerProfileId: "profile",
  });
  const registry = createManagedProcessRegistry({
    store: ledger,
    enrollmentId,
    launchId: "launch",
  });
  const time = clock(),
    challenges = [];
  const options = {
    profiles,
    profileId: "profile",
    workspaceRealpath: f.workspace,
    relay,
    attachment,
    owner: f.owner,
    domain: f.domain,
    processRegistry: registry,
    startupInputs: {
      sourceCommit: "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a",
      stableAdministratorInputs: true,
      independentConfigServer: "absent",
    },
    onChallenge: (v) => {
      challenges.push(v);
      writeFileSync(
        join(f.workspace, ".interactive-user-verified"),
        "fixture-only user completion",
      );
    },
    checkAccount: (v) => {
      if (v.account.email !== "fixture@example.invalid")
        throw Error("private account mismatch");
    },
    clock: {
      now: time.now,
      setTimeout: time.setTimeout,
      clearTimeout: time.clearTimeout,
    },
    requestTimeoutMs: 5000,
    ...patch,
  };
  await writeFile(
    join(f.workspace, ".interactive-mode.json"),
    JSON.stringify({ mode }),
  );
  t.after(async () => {
    let failure;
    for (const close of [
      () => control?.close(),
      () => session?.close(),
      () => relay.close(),
      () => tracker.close(),
      () => db.close(),
    ]) {
      try {
        await close();
      } catch (e) {
        failure ??= e;
      }
    }
    await baseCleanup();
    // An earlier failed cleanup attempt stays failed. Only independently known
    // late receipt permits fixture teardown, never timeout/kill acknowledgement.
    if (
      failure &&
      !(
        failure.code === "CLEANUP_UNCONFIRMED" &&
        control?.status().cleanup === "confirmed"
      )
    )
      throw failure;
  });
  return {
    ...f,
    store,
    relay,
    profiles,
    time,
    challenges,
    options,
    registry,
    ledger,
    make() {
      return (control = assembly.createCodexInteractiveSession(options));
    },
    async open() {
      control ??= assembly.createCodexInteractiveSession(options);
      return (session = await control.open());
    },
    async trace() {
      try {
        return (
          await readFile(join(f.workspace, ".interactive-trace.jsonl"), "utf8")
        )
          .trim()
          .split("\n")
          .map(JSON.parse);
      } catch {
        return [];
      }
    },
  };
}
test("actual owned stdio authenticates before fresh thread and two incremental turns carry contract once", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  assert.equal(
    (await s.submit([{ type: "text", text: "one" }])).status,
    "completed",
  );
  assert.equal(
    (await s.submit([{ type: "text", text: "two" }])).status,
    "completed",
  );
  const frames = await f.trace(),
    methods = frames.map((x) => x.method);
  assert.deepEqual(methods, [
    "initialize",
    "initialized",
    "config/read",
    "configRequirements/read",
    "account/login/start",
    "account/read",
    "config/read",
    "configRequirements/read",
    "thread/start",
    "turn/start",
    "turn/start",
  ]);
  assert.equal(f.challenges.length, 1);
  assert.equal(frames.filter((x) => x.params?.developerInstructions).length, 1);
  assert.deepEqual(frames.at(-1).params, {
    threadId: "owned-thread",
    input: [{ type: "text", text: "two", text_elements: [] }],
  });
  const details = JSON.parse(
    await readFile(join(f.workspace, ".interactive-process.json"), "utf8"),
  );
  assert.equal(details.mode, 448);
  await s.close();
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  await assert.rejects(readFile(details.home + "/config.toml"), {
    code: "ENOENT",
  });
});

async function phase(f, method) {
  const end = performance.now() + 2500;
  while (!(await f.trace()).some((x) => x.method === method)) {
    if (performance.now() > end) throw Error("controlled phase missing");
    await new Promise((r) => setTimeout(r, 5));
  }
}
for (const mode of [
  "file-policy",
  "required-keyring",
  "denied-login",
  "foreign-provider",
  "late-policy",
  "wrong-account",
  "foreign-login",
])
  test(
    "same-process refuses " + mode + " without thread or replay",
    async (t) => {
      const f = await fixture(t, mode),
        c = f.make();
      await assert.rejects(
        f.open(),
        (e) =>
          e.message === "Interactive Codex unavailable" &&
          /^AUTH_/.test(e.code),
      );
      const frames = await f.trace();
      assert.equal(
        frames.some((x) => x.method === "thread/start"),
        false,
      );
      assert.equal(
        frames.filter((x) => x.method === "account/login/start").length,
        ["late-policy", "wrong-account", "foreign-login"].includes(mode)
          ? 1
          : 0,
      );
      await c.close();
      assert.equal(c.status().cleanup, "confirmed");
      assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
    },
  );
test("unknown independent policy source and descriptor overrides refuse before any process", async (t) => {
  const f = await fixture(t);
  for (const startupInputs of [
    { ...f.options.startupInputs, independentConfigServer: "unknown" },
    { ...f.options.startupInputs, stableAdministratorInputs: false },
    { ...f.options.startupInputs, ready: true },
  ])
    assert.throws(
      () =>
        assembly.createCodexInteractiveSession({ ...f.options, startupInputs }),
      (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
    );
  const getter = { ...f.options };
  Object.defineProperty(getter, "onChallenge", {
    get() {
      throw Error("must not read");
    },
    enumerable: true,
  });
  assert.throws(
    () => assembly.createCodexInteractiveSession(getter),
    (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
  );
  assert.deepEqual(await f.trace(), []);
});
for (const action of ["cancel", "revoke", "close"])
  test(
    "held auth request " +
      action +
      " fences same incarnation and retains original request until actual close",
    async (t) => {
      const f = await fixture(t, "hold-login"),
        c = f.make(),
        opening = f.open();
      const rejected = assert.rejects(opening, (e) => /^AUTH_/.test(e.code));
      await phase(f, "account/login/start");
      assert.equal(c.status().cleanup, "unconfirmed");
      const closing = c[action]();
      await rejected;
      if (closing) await closing;
      await c.close();
      assert.equal(
        (await f.trace()).some((x) => x.method === "thread/start"),
        false,
      );
      assert.equal(c.status().cleanup, "confirmed");
      assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
      await assert.rejects(c.open(), (e) => /^AUTH_/.test(e.code));
    },
  );
test("original auth deadline includes pending config and is never refreshed by later assembly phases", async (t) => {
  const f = await fixture(t, "hold-config"),
    c = f.make(),
    opening = f.open(),
    rejected = assert.rejects(opening, (e) => /^AUTH_/.test(e.code));
  await phase(f, "config/read");
  f.time.advance(300000);
  await rejected;
  await c.close();
  assert.equal(c.status().code, "AUTH_EXPIRED");
  assert.equal(c.status().cleanup, "confirmed");
  assert.equal(
    (await f.trace()).some((x) => x.method === "account/login/start"),
    false,
  );
});
test("grant expires at original 15min, prevents further turns and confirms actual process close", async (t) => {
  const f = await fixture(t),
    c = f.make(),
    s = await f.open();
  assert.equal(c.status().productionEligibility, "unqualified");
  f.time.advance(899999);
  assert.equal(
    (await s.submit([{ type: "text", text: "one" }])).status,
    "completed",
  );
  f.time.advance(1);
  await assert.rejects(
    s.submit([{ type: "text", text: "late" }]),
    (e) => e.code === "GRANT_EXPIRED",
  );
  await c.close();
  assert.equal(
    (await f.trace()).filter((x) => x.method === "turn/start").length,
    1,
  );
  assert.equal(c.status().cleanup, "confirmed");
});
test("challenge callback synchronous revoke cannot publish thread", async (t) => {
  const f = await fixture(t, "hold-login");
  let mutated = false;
  // Core asynchronous transaction cannot be smuggled into the primitive-void
  // callback. Explicit cancellation models the synchronous local half of revoke.
  const c = assembly.createCodexInteractiveSession({
    ...f.options,
    onChallenge() {
      mutated = true;
      c.revoke();
    },
  });
  const opening = c.open();
  await assert.rejects(opening, (e) => /^AUTH_/.test(e.code));
  await c.close();
  assert.equal(mutated, true);
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
});
test("actual original Tracker retirement during pending login prevents all subsequent use", async (t) => {
  const f = await fixture(t, "authority-completion"),
    c = f.make(),
    opening = f.open(),
    rejected = assert.rejects(opening);
  await phase(f, "account/login/start");
  await f.store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  await f.store.transact((s) => {
    s.projects[0].ownerId = "human";
  });
  await writeFile(
    join(f.workspace, ".interactive-release"),
    "fixed fixture release",
  );
  await rejected;
  await c.close();
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
});
test("late source completion after cancel cannot reenter retired transport or create a thread", async (t) => {
  const f = await fixture(t, "late-completion"),
    c = f.make(),
    opening = f.open(),
    rejected = assert.rejects(opening);
  await phase(f, "account/login/start");
  c.cancel();
  await rejected;
  await c.close();
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
});
test("lost original login receipt has one invocation, no replay and physical cleanup independent of auth outcome", async (t) => {
  const f = await fixture(t, "lost-start"),
    c = f.make(),
    opening = f.open();
  await phase(f, "account/login/start");
  assert.equal(c.status().auth.pendingRequests, 1);
  assert.equal(c.status().cleanup, "unconfirmed");
  await assert.rejects(
    opening,
    (e) => e.outcome === "outcome_unknown" && /^AUTH_/.test(e.code),
  );
  await c.close();
  const frames = await f.trace();
  assert.equal(
    frames.filter((x) => x.method === "account/login/start").length,
    1,
  );
  assert.equal(
    frames.some((x) => x.method === "thread/start"),
    false,
  );
  assert.equal(c.status().cleanup, "confirmed");
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
});
test("foreign immutable registry with equal profile metadata cannot replace the approved executable/model", async (t) => {
  const f = await fixture(t),
    record = f.profiles.get("profile");
  const profiles = createManagedPilotProfiles({
    records: [{ ...record, modelId: "other-model" }],
  });
  assert.throws(
    () => assembly.createCodexInteractiveSession({ ...f.options, profiles }),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  assert.deepEqual(await f.trace(), []);
});

test("public transport/config/argv/ready DTOs cannot replace fixed private assembly inputs", async (t) => {
  const f = await fixture(t);
  for (const patch of [
    { transport: {} },
    { assertEligible() {} },
    { effectiveMode: "ephemeral" },
    { extraArgs: [] },
    { env: {} },
    { executable: "/fake/other" },
  ])
    assert.throws(
      () => assembly.createCodexInteractiveSession({ ...f.options, ...patch }),
      (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
    );
  assert.deepEqual(await f.trace(), []);
});
test("executable bytes must match the original approved immutable profile before version discovery", async (t) => {
  const f = await fixture(t);
  // A different genuine registry is still foreign; identity rejection precedes
  // hashing/spawn, rather than using equal profile IDs as executable authority.
  const record = f.profiles.get("profile");
  const profiles = createManagedPilotProfiles({
    records: [
      {
        ...record,
        executableIdentity: {
          ...record.executableIdentity,
          sha256: "0".repeat(64),
        },
      },
    ],
  });
  assert.throws(
    () => assembly.createCodexInteractiveSession({ ...f.options, profiles }),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  assert.deepEqual(await f.trace(), []);
});
test("actual stdio owns original requests before escape, protects species and ignores shadowed then", async (t) => {
  const { CodexStdio } = await import("../src/codex-stdio.mjs");
  const { mkdir } = await import("node:fs/promises");
  const f = await fixture(t),
    home = join(f.workspace, "direct-stdio-home");
  await mkdir(home);
  await writeFile(
    join(f.workspace, ".fake-mode.json"),
    JSON.stringify({ mode: "out-of-order" }),
  );
  const transport = new CodexStdio({
    executable: fileURLToPath(
      new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url),
    ),
    cwd: f.workspace,
    env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", CODEX_HOME: home },
    timeoutMs: 5000,
    onNotification() {},
    onFailure() {},
    processRegistry: f.registry,
  });
  t.after(() => transport.close());
  const a = transport.request("initialize", {}),
    b = transport.request("config/read", {});
  const d = Object.getOwnPropertyDescriptor(a, "constructor");
  assert.equal(d.writable, false);
  assert.equal(d.configurable, false);
  assert.equal(Object.isFrozen(d.value), true);
  assert.throws(
    () =>
      Object.defineProperty(a, "constructor", {
        get() {
          throw Error("must not install");
        },
      }),
    TypeError,
  );
  let thenCalls = 0;
  Object.defineProperty(a, "then", {
    get() {
      thenCalls++;
      throw Error("must not read");
    },
  });
  const value = await Reflect.apply(Promise.prototype.then, a, [(v) => v]);
  assert.deepEqual(value, { method: "initialize" });
  assert.deepEqual(await b, { method: "config/read" });
  assert.equal(thenCalls, 0);
  // Deliberately discard an original pending request: its private rejection
  // observer already existed before write/close; no parent global listener.
  transport.request("initialize", {});
  await transport.close();
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
});
test("cancel during owned version discovery retains private home until actual probe close", async (t) => {
  const { stat } = await import("node:fs/promises");
  const f = await fixture(t, "hold-version"),
    c = f.make(),
    opening = f.open(),
    rejected = assert.rejects(opening);
  let info;
  const end = performance.now() + 2500;
  while (!info) {
    try {
      info = JSON.parse(
        await readFile(join(f.workspace, ".interactive-version.json"), "utf8"),
      );
    } catch {
      if (performance.now() > end) throw Error("owned probe phase missing");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  c.cancel();
  assert.equal(c.status().cleanup, "unconfirmed");
  assert.throws(
    () => f.registry.assertStopped(),
    (e) => e.code === "close_unconfirmed",
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await stat(info.home)).isDirectory(), true);
  await rejected;
  await c.close();
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  await assert.rejects(stat(info.home), { code: "ENOENT" });
});
test("unsupported pending challenge callback remains Owner-held after app-server closes; only original late settlement releases it", async (t) => {
  const { ownedDeferred, drain } = await import(
    "./fixtures/codex-device-auth.mjs"
  );
  const f = await fixture(t, "hold-login"),
    source = ownedDeferred();
  f.options.onChallenge = () => source.promise;
  const c = f.make();
  await assert.rejects(f.open(), (e) => e.code === "AUTH_CALLBACK_FAILED");
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  assert.equal(c.status().cleanup, "unconfirmed");
  assert.ok(c.status().auth.pendingSources > 0);
  await assert.rejects(c.close(), (e) => e.code === "CLEANUP_UNCONFIRMED");
  source.resolve();
  await drain();
  assert.equal(c.status().cleanup, "confirmed");
  // No cleanup retry, no changed historical receipt, no auth/thread replay.
  await assert.rejects(c.close(), (e) => e.code === "CLEANUP_UNCONFIRMED");
  assert.equal(
    (await f.trace()).some((x) => x.method === "thread/start"),
    false,
  );
});
for (const nth of [1, 2])
  test(
    "timer installation failure " +
      nth +
      " cannot claim cleanup before original scheduled callback ends",
    async (t) => {
      const f = await fixture(t);
      let installs = 0;
      f.options.clock = {
        ...f.options.clock,
        setTimeout(fn, ms) {
          const handle = f.time.setTimeout(fn, ms);
          if (++installs === nth) throw Error("synthetic private timer fault");
          return handle;
        },
      };
      const c = f.make();
      await assert.rejects(f.open(), (e) => e.code === "CLOCK_UNAVAILABLE");
      assert.deepEqual(await f.trace(), []);
      assert.equal(c.status().cleanup, "unconfirmed");
      await assert.rejects(c.close(), (e) => e.code === "CLEANUP_UNCONFIRMED");
      f.time.advance(900000);
      assert.equal(c.status().cleanup, "confirmed");
    },
  );
test("throwing assembly timer clear refuses session publication and retains timer ownership until its callback", async (t) => {
  const f = await fixture(t);
  let clears = 0;
  f.options.clock = {
    ...f.options.clock,
    clearTimeout(handle) {
      if (++clears === 2) throw Error("synthetic private clear fault");
      f.time.clearTimeout(handle);
    },
  };
  const c = f.make();
  try {
    await assert.rejects(f.open(), (e) => e.code === "CLOCK_UNAVAILABLE");
    assert.equal(c.status().cleanup, "unconfirmed");
    await assert.rejects(c.close(), (e) => e.code === "CLEANUP_UNCONFIRMED");
    assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  } finally {
    f.time.advance(300000);
    c.status();
  }
  assert.equal(c.status().cleanup, "confirmed");
  assert.equal(
    (await f.trace()).some((x) => x.method === "turn/start"),
    false,
  );
});
test("private constructor rejects Proxy before any descriptor trap or source side effect", async (t) => {
  const f = await fixture(t);
  let traps = 0;
  const value = new Proxy(
    { ...f.options },
    {
      getOwnPropertyDescriptor() {
        traps++;
        throw Error("synthetic must not run");
      },
    },
  );
  assert.throws(
    () => assembly.createCodexInteractiveSession(value),
    (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
  );
  assert.equal(traps, 0);
  assert.deepEqual(await f.trace(), []);
});
test("invalid request bounds reject synchronously before claiming an owned run", async (t) => {
  const f = await fixture(t);
  for (const requestTimeoutMs of [0, 9, 300001, NaN, "5000"])
    assert.throws(
      () =>
        assembly.createCodexInteractiveSession({
          ...f.options,
          requestTimeoutMs,
        }),
      (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
    );
  assert.deepEqual(await f.trace(), []);
});
test("captured private clock and constructor inputs cannot be replaced from an Owner callback", async (t) => {
  const f = await fixture(t),
    c = f.make();
  let changed = false;
  f.setVerify(() => {
    if (changed) return;
    changed = true;
    f.options.clock.now = () => Infinity;
    f.options.clock.clearTimeout = () => {
      throw Error("must not call replaced port");
    };
    f.options.startupInputs.independentConfigServer = "unknown";
    Object.defineProperty(f.options, "checkAccount", {
      get() {
        throw Error("late getter must not run");
      },
      configurable: true,
    });
  });
  const s = await f.open();
  assert.equal(changed, true);
  assert.equal(
    (await s.submit([{ type: "text", text: "current" }])).status,
    "completed",
  );
  await c.close();
  assert.equal(c.status().cleanup, "confirmed");
});

// Sizes are artifact policy, independent of image/arena/input/wire limits.
const pinnedNativeBytes = 270815376,
  executableCapBytes = 512 * 1024 * 1024;
for (const bytes of [
  pinnedNativeBytes,
  executableCapBytes,
  executableCapBytes + 1,
])
  test(
    "executable size policy reaches streaming read only within cap: " + bytes,
    async (t) => {
      const f = await fixture(t),
        originalOpen = fsPromises.open;
      let reads = 0,
        closes = 0;
      t.mock.method(fsPromises, "open", async (path, ...args) => {
        if (path !== executable)
          return Reflect.apply(originalOpen, fsPromises, [path, ...args]);
        return {
          async stat() {
            return {
              isFile: () => true,
              size: bytes,
              dev: 1,
              ino: 2,
              mtimeMs: 3,
            };
          },
          async read() {
            reads++;
            throw Error("controlled first-read barrier");
          },
          async close() {
            closes++;
          },
        };
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          f.open(),
          (e) =>
            e.code ===
            (bytes <= executableCapBytes
              ? "open_failed"
              : "AUTH_EXECUTABLE_MISMATCH"),
        );
        assert.equal(reads, bytes <= executableCapBytes ? 1 : 0);
        assert.equal(closes, 1);
        assert.deepEqual(await f.trace(), []);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  );

function virtualDigest(bytes) {
  const hash = createHash("sha256"),
    chunk = Buffer.alloc(65536);
  for (let remaining = bytes; remaining > 0; remaining -= chunk.length)
    hash.update(chunk.subarray(0, Math.min(remaining, chunk.length)));
  return hash.digest("hex");
}
test("pinned-size virtual artifact passes full bounded streaming hash without giant allocation or native execution", async (t) => {
  // The fake FD models a 270815376-byte zero stream using the verifier's one
  // 64KiB buffer. It is not an OS FD or the real native bytes/hash qualification.
  const f = await fixture(t, "normal", {}, virtualDigest(pinnedNativeBytes)),
    originalOpen = fsPromises.open;
  let position = 0,
    reads = 0,
    closes = 0,
    maxRead = 0;
  t.mock.method(fsPromises, "open", async (path, ...args) => {
    if (path !== executable)
      return Reflect.apply(originalOpen, fsPromises, [path, ...args]);
    return {
      async stat() {
        return {
          isFile: () => true,
          size: pinnedNativeBytes,
          dev: 1,
          ino: 2,
          mtimeMs: 3,
        };
      },
      async read(buffer, offset, length) {
        reads++;
        maxRead = Math.max(maxRead, length);
        const bytesRead = Math.min(length, pinnedNativeBytes - position);
        buffer.fill(0, offset, offset + bytesRead);
        position += bytesRead;
        return { bytesRead };
      },
      async close() {
        closes++;
      },
    };
  });
  syncBuiltinESMExports();
  try {
    const s = await f.open();
    assert.equal(s.readTurn().status, "ready");
    assert.equal(position, pinnedNativeBytes);
    assert.equal(reads, Math.ceil(pinnedNativeBytes / 65536) + 1);
    assert.equal(maxRead, 65536);
    assert.equal(closes, 1);
    await s.close();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const fault of ["digest", "inode"])
  test(
    "executable bound correction retains " + fault + " verification",
    async (t) => {
      const f = await fixture(t),
        originalOpen = fsPromises.open;
      let stats = 0,
        reads = 0,
        closes = 0;
      t.mock.method(fsPromises, "open", async (path, ...args) => {
        const fd = await Reflect.apply(originalOpen, fsPromises, [
          path,
          ...args,
        ]);
        if (path !== executable) return fd;
        return {
          async stat() {
            const s = await fd.stat();
            stats++;
            return {
              isFile: () => s.isFile(),
              size: s.size,
              dev: s.dev,
              ino: s.ino + (fault === "inode" && stats === 2 ? 1 : 0),
              mtimeMs: s.mtimeMs,
            };
          },
          async read(buffer, ...args) {
            const result = await fd.read(buffer, ...args);
            if (fault === "digest" && reads === 0 && result.bytesRead)
              buffer[0] ^= 1;
            reads++;
            return result;
          },
          async close() {
            await fd.close();
            closes++;
          },
        };
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          f.open(),
          (e) => e.code === "AUTH_EXECUTABLE_MISMATCH",
        );
        assert.ok(reads > 0);
        assert.equal(closes, 1);
        assert.deepEqual(await f.trace(), []);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  );

for (const phase of ["pre", "post"])
  for (const shape of [
    "enabled",
    "disabled",
    "null",
    "array",
    "string",
    "number",
  ])
    test(
      "standalone MCP " +
        phase +
        " " +
        shape +
        " refuses before thread publication",
      async (t) => {
        const f = await fixture(t, `mcp-${phase}-${shape}`),
          c = f.make();
        await assert.rejects(
          f.open(),
          (e) => e.code === "AUTH_CONFIG_UNAVAILABLE",
        );
        const frames = await f.trace();
        assert.equal(
          frames.some((x) => x.method === "thread/start"),
          false,
        );
        assert.equal(
          frames.filter((x) => x.method === "account/login/start").length,
          phase === "pre" ? 0 : 1,
        );
        assert.equal(
          frames.filter((x) => x.method === "account/read").length,
          phase === "pre" ? 0 : 1,
        );
        assert.equal(f.challenges.length, phase === "pre" ? 0 : 1);
        if (phase === "post") assert.equal(c.status().auth.flowCompleted, true);
        else assert.equal(c.status().auth, undefined);
        assert.equal(
          frames.filter((x) => x.method === "config/read").length,
          phase === "pre" ? 1 : 2,
        );
        await c.close();
        assert.equal(c.status().cleanup, "confirmed");
        assert.equal(
          f.registry.assertStopped().kind,
          "physical-process-stopped",
        );
      },
    );
for (const mode of ["normal", "mcp-pre-empty", "mcp-post-empty"])
  test("standalone MCP absent or empty stays eligible: " + mode, async (t) => {
    const f = await fixture(t, mode),
      c = f.make(),
      s = await f.open();
    assert.equal(s.capabilities.tools, false);
    assert.equal(s.readTurn().status, "ready");
    const frames = await f.trace();
    assert.equal(frames.filter((x) => x.method === "thread/start").length, 1);
    assert.equal(frames.filter((x) => x.method === "config/read").length, 2);
    await c.close();
    assert.equal(c.status().cleanup, "confirmed");
  });
