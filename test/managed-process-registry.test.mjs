import test from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createManagedProcessRegistry } from "../src/managed-process-registry.mjs";
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-registry-"))),
    file = join(dir, "db.sqlite");
  const store = new ConversationStore(file),
    sql = new DatabaseSync(file);
  t.after(() => {
    sql.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.registerAgent({ projectId: "p", agentId: "owner" });
  store.registerChannel({
    projectId: "p",
    channelId: "c",
    kind: "private",
    mainAgentId: "owner",
  });
  const ctl = store.managedExecutorState({ runtimeOwner: "runtime-a" });
  const { enrollmentId } = ctl.enroll({
    scope: { projectId: "p", channelId: "c", agentId: "owner" },
    approvalId: "approved",
    authorizationVersion: 1,
    workspacePath: dir,
    providerProfileId: "fixture",
  });
  const options = { store: ctl, enrollmentId, launchId: "launch" };
  return { ctl, sql, options, registry: createManagedProcessRegistry(options) };
}
function child(pid = 12345) {
  const c = new ChildProcess();
  if (pid !== undefined) c.pid = pid;
  c.kills = [];
  c.kill = (signal) => {
    c.kills.push(signal);
    return true;
  };
  return c;
}
const close = (c) => c.emit("close", 0, null);
const failure = (code) => (e) =>
  e.code === code && e.outcome === "outcome_unknown";

test("track records physical roles and only observed close produces generated receipts", (t) => {
  const f = fixture(t),
    a = child(),
    b = child(12346);
  f.registry.track({ role: "probe", child: a });
  f.registry.track({ role: "app-server", child: b });
  assert.deepEqual(
    f.sql
      .prepare("SELECT role FROM managed_processes ORDER BY pid")
      .all()
      .map((x) => x.role),
    ["probe", "app-server"],
  );
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(a);
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(b);
  const receipt = f.registry.assertStopped();
  assert.equal(receipt.kind, "physical-process-stopped");
  assert.match(receipt.receiptId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.registry.assertStopped(), receipt);
  f.ctl.releaseLaunch({ launchId: "launch", receiptId: receipt.receiptId });
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "stopped",
  );
});

test("kill ack, exit event and timers cannot prove close", (t) => {
  const f = fixture(t),
    c = child();
  f.registry.track({ role: "app-server", child: c });
  c.kill("SIGTERM");
  c.emit("exit", 0, null);
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  assert.equal(
    f.sql.prepare("SELECT exit_receipt FROM managed_processes").get()
      .exit_receipt,
    null,
  );
  assert.throws(() =>
    f.registry.assertStopped({ receiptId: "forged", ttlMs: 1 }),
  );
  close(c);
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
});

test("restart without original handles cannot replace a reserved launch", (t) => {
  const f = fixture(t);
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  assert.throws(
    () => createManagedProcessRegistry(f.options),
    (e) => e.code === "workspace_busy",
  );
  assert.throws(
    () =>
      createManagedProcessRegistry({ ...f.options, launchId: "replacement" }),
    (e) => e.code === "workspace_busy",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("a registry that tracked no child proves the launch never started: the proof releases the launch and its reservation, refuses a late child, and takes no argument", (t) => {
  const f = fixture(t);
  const receipt = f.registry.assertNeverStarted();
  assert.equal(receipt.kind, "never-started");
  assert.match(receipt.receiptId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.registry.assertNeverStarted(), receipt);
  assert.throws(() => f.registry.assertNeverStarted({ receiptId: "forged" }));
  // The empty registry is still no proof of a stop.
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  f.ctl.releaseLaunch({ launchId: "launch", receiptId: receipt.receiptId });
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "stopped",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    0,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_processes").get().n,
    0,
  );
  // A child appearing after the proof is refused like one after a stop.
  const late = child(12347);
  assert.throws(() => f.registry.track({ role: "app-server", child: late }));
  assert.deepEqual(late.kills, ["SIGTERM"]);
});

test("a registry that tracked a child never proves a never-started launch, even after the child's close", (t) => {
  const f = fixture(t),
    c = child();
  f.registry.track({ role: "app-server", child: c });
  assert.throws(() => f.registry.assertNeverStarted(), failure("close_unconfirmed"));
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  close(c);
  assert.throws(() => f.registry.assertNeverStarted(), failure("close_unconfirmed"));
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
});

test("recordProcess failure marks orphan and kills but still requires real close", (t) => {
  const f = fixture(t),
    c = child();
  f.sql.exec(
    "CREATE TRIGGER fault BEFORE INSERT ON managed_processes BEGIN SELECT RAISE(ABORT,'synthetic secret'); END",
  );
  assert.throws(
    () => f.registry.track({ role: "app-server", child: c }),
    failure("process_registry_failed"),
  );
  assert.deepEqual(c.kills, ["SIGTERM"]);
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(c);
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
});

test("recordExit failure blocks stop assertion even after a physical close", (t) => {
  const f = fixture(t),
    c = child();
  f.registry.track({ role: "probe", child: c });
  f.sql.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON managed_processes BEGIN SELECT RAISE(ABORT,'synthetic secret'); END",
  );
  assert.doesNotThrow(() => close(c));
  assert.throws(
    () => f.registry.assertStopped(),
    failure("process_registry_failed"),
  );
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
});

test("spawn failure with no PID is verified by error plus close rather than fabricated process row", (t) => {
  const f = fixture(t),
    c = child();
  delete c.pid;
  f.registry.track({ role: "probe", child: c });
  c.emit("error", Object.assign(new Error("synthetic"), { code: "ENOENT" }));
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(c);
  assert.equal(f.registry.assertStopped().kind, "physical-process-stopped");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_processes").get().n,
    0,
  );
});

test("registry rejects receipt injection, duplicate handles and tracking after stop assertion", (t) => {
  const f = fixture(t),
    c = child();
  assert.throws(() =>
    f.registry.track({ role: "probe", child: c, receiptId: "forged" }),
  );
  f.registry.track({ role: "probe", child: c });
  assert.throws(() => f.registry.track({ role: "probe", child: c }));
  close(c);
  f.registry.assertStopped();
  const late = child(12347);
  assert.throws(() => f.registry.track({ role: "app-server", child: late }));
  assert.deepEqual(late.kills, ["SIGTERM"]);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("an unconfirmed physical stop is persistently orphaned without freeing its workspace", (t) => {
  const f = fixture(t),
    c = child();
  f.registry.track({ role: "app-server", child: c });
  c.kill("SIGTERM");
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("transport stop timeout observes kill acknowledgements but leaves orphan evidence", async (t) => {
  const { default: childProcess } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const { PassThrough } = await import("node:stream");
  const { CodexStdio } = await import("../src/codex-stdio.mjs");
  const f = fixture(t),
    c = child();
  c.stdin = new PassThrough();
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  const mock = t.mock.method(childProcess, "spawn", () => c);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const transport = new CodexStdio({
    executable: "/synthetic",
    cwd: "/synthetic",
    env: {},
    timeoutMs: 100,
    processRegistry: f.registry,
    onNotification() {},
    onFailure() {},
  });
  await assert.rejects(transport.close(), failure("close_unconfirmed"));
  assert.deepEqual(c.kills, ["SIGTERM", "SIGTERM", "SIGKILL"]);
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(c);
});

for (const failRole of [null, "app-server"])
  test(`actual fake adapter registry integration ${failRole ?? "normal"} persists close evidence`, async (t) => {
    const { openCodexSession } = await import("../src/codex-managed.mjs");
    const { fileURLToPath } = await import("node:url");
    const { writeFileSync } = await import("node:fs");
    const f = fixture(t);
    const cwd = f.sql
      .prepare("SELECT workspace FROM managed_enrollments")
      .get().workspace;
    writeFileSync(
      join(cwd, ".fake-mode.json"),
      JSON.stringify({ mode: "normal" }),
    );
    if (failRole)
      f.sql.exec(
        "CREATE TRIGGER fault BEFORE INSERT ON managed_processes WHEN NEW.role='app-server' BEGIN SELECT RAISE(ABORT,'synthetic'); END",
      );
    const options = {
      executable: fileURLToPath(
        new URL("fixtures/fake-codex-app-server.mjs", import.meta.url),
      ),
      cwd,
      model: "fake-model",
      contract: "fixture short contract",
      processRegistry: f.registry,
    };
    if (failRole) await assert.rejects(openCodexSession(options));
    else {
      const s = await openCodexSession(options);
      assert.equal(
        (await s.submit([{ type: "text", text: "fixture" }])).status,
        "completed",
      );
      await s.close();
    }
    const rows = f.sql
      .prepare("SELECT role,exit_receipt FROM managed_processes ORDER BY role")
      .all();
    assert.equal(rows.length, failRole ? 1 : 2);
    assert.ok(rows.every((r) => typeof r.exit_receipt === "string"));
    const receipt = f.registry.assertStopped();
    f.ctl.releaseLaunch({ launchId: "launch", receiptId: receipt.receiptId });
    assert.equal(
      f.sql.prepare("SELECT state FROM managed_launches").get().state,
      "stopped",
    );
  });

test("a child appearing after stop assertion cannot reuse the old receipt", (t) => {
  const f = fixture(t),
    c = child();
  f.registry.track({ role: "probe", child: c });
  close(c);
  f.registry.assertStopped();
  const late = child(12347);
  assert.throws(() => f.registry.track({ role: "app-server", child: late }));
  assert.throws(() => f.registry.assertStopped(), failure("close_unconfirmed"));
  close(late);
  assert.throws(
    () => f.registry.assertStopped(),
    failure("process_registry_failed"),
  );
});
