// The live Claude profile at the route, on a temporary ledger: the service
// mode follows the profile, the project-bound credential is read by the CLI
// adapter through the trusted reader — once per launch, never at composition —
// a missing value fails the launch visibly with nothing sent and nothing on the
// ordinary path, a fixture profile never asks, and nothing live composes
// without a reader. The executable is the test-local environment probe over the
// scripted stream stand-in: it records non-secret facts only and never opens a
// network connection, so nothing here reaches the live gateway.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { claudeLiveGateway } from "../src/claude-managed.mjs";
import { startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";

const probe = fileURLToPath(new URL("fixtures/claude-env-probe.mjs", import.meta.url));
const gateway = claudeLiveGateway.endpoint;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const eventually = async (probe, what, timeout = 30000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + what);
};

const profileOf = (mode, endpoint, model) => ({
  id: "claude-" + mode,
  provider: "claude",
  mode,
  executable: probe,
  model,
  contractVersion: "claude-dm-v1",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
  endpoint,
});

async function harness(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-claude-live-")));
  const workspace = join(dir, "private");
  await mkdir(workspace);
  const file = join(dir, "managed-claude.sqlite");
  // An ordinary binding: a project without the pilot anchor and without any
  // managed activation. The route only asks the Core for snapshots.
  const snapshot = {
    projects: [
      {
        id: "p",
        status: "active",
        ownerId: "ou_owner",
        appId: "cli_fixture",
        brand: "feishu",
        workspacePath: workspace,
      },
    ],
    messages: [],
    events: [],
  };
  const core = { snapshot: () => snapshot, subscribeCommitted: () => () => {} };
  const model = await localModel(() => ({ type: "text", text: "unused" }));
  const services = [],
    events = [],
    asks = [],
    outbound = [];
  let reader = async () => undefined;
  // credentials null composes without a reader; a given object is passed as
  // is (malformed ones included); otherwise the reader records every key it is
  // asked for.
  const start = async (profile, { credentials } = {}) => {
    const service = await startManagedClaudeRouting({
      file,
      core,
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" }],
      profile,
      observe: (record) => events.push(record),
      ...(credentials === null
        ? {}
        : {
            credentials:
              credentials ??
              ({
                get: (key) => {
                  asks.push(key);
                  return reader(key);
                },
              }),
          }),
    });
    services.push(service);
    return service;
  };
  const transport = {
    appId: "cli_fixture",
    check() {},
    sendText: async (input) => {
      outbound.push(input);
      return { messageId: "om_out" + outbound.length };
    },
  };
  const event = (messageId, text) =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        app_id: "cli_fixture",
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: messageId,
          chat_id: "oc_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      },
      "FAKE-BOT",
    );
  const rows = (sql) => {
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all().map((r) => ({ ...r }));
    } finally {
      db.close();
    }
  };
  // What the probe recorded in the launch workspace, by phase.
  const probeRecord = async (phase) =>
    JSON.parse(await readFile(join(workspace, `.claude-env-probe-${phase}.json`), "utf8"));
  t.after(async () => {
    let failure;
    for (const service of services.splice(0)) {
      try {
        await service.close();
      } catch (error) {
        failure ??= error;
      }
    }
    await model.close();
    await rm(dir, { recursive: true, force: true });
    if (failure) throw failure;
  });
  return {
    dir,
    workspace,
    file,
    model,
    events,
    asks,
    outbound,
    start,
    probeRecord,
    rows,
    setReader: (fn) => {
      reader = fn;
    },
    // Close one route in the test itself (it leaves the harness's care): a
    // close whose confirmation is asserted must not be repeated at teardown.
    close: (service) => {
      services.splice(services.indexOf(service), 1);
      return service.close();
    },
    receive: (service, messageId, text) =>
      service.receive("p", event(messageId, text), transport),
    settled: (messageId) =>
      events.findLast((e) => e.kind === "settled" && e.messageId === messageId),
    opened: () => events.filter((e) => e.kind === "open"),
  };
}

const live = () => profileOf("live", gateway, "glm-5.4");

test("composition: a live profile composes nothing without a credentials reader, with a malformed one, or against anything but the exact reviewed gateway and model — and no ledger opens", async (t) => {
  const h = await harness(t);
  await assert.rejects(h.start(live(), { credentials: null }), /credentials reader/);
  await assert.rejects(
    h.start(live(), { credentials: { get: 42 } }),
    /Invalid Claude routing options/,
  );
  for (const [what, profile] of [
    ["the loopback fixture", { ...live(), endpoint: h.model.endpoint }],
    ["a trailing slash on the gateway", { ...live(), endpoint: gateway + "/" }],
    ["an unreviewed model", { ...live(), model: "glm-4.6" }],
  ])
    await assert.rejects(
      h.start(profile),
      (error) => error.code === "invalid_options",
      what,
    );
  assert.equal(existsSync(h.file), false);
  assert.deepEqual(h.asks, []);
  assert.equal(await readFile(join(h.workspace, ".claude-env-probe-version.json"), "utf8").then(() => true, () => false), false);
});

test("a fixture profile never asks the reader, even though the entry always passes one: the child's environment is the fixture's", { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const service = await h.start(profileOf("fixture", h.model.endpoint, "claude-sonnet-4-6"));
  assert.equal((await h.receive(service, "om_fx1", "Remember WORD-fx1. Reply OK.")).status, "received");
  await eventually(() => h.settled("om_fx1"), "the fixture turn to settle");
  assert.equal(h.settled("om_fx1").delivery, "sent");
  assert.deepEqual(h.asks, []);
  const session = await h.probeRecord("session");
  assert.equal(session.apiKey, "local-fixture-only");
  assert.equal(session.authTokenSha256, null);
  assert.equal(session.baseUrl, h.model.endpoint);
  assert.equal(h.opened()[0].credentialRef, null);
});

for (const [shape, reader] of [
  ["missing", async () => undefined],
  ["empty", async () => ""],
  ["unreadable", async () => { throw new Error("secrets unavailable"); }],
])
  test(`a live profile with a ${shape} credential: the reader is asked for the fixed project-bound reference once per launch, after the build is qualified; the launch fails with nothing sent, no child, and nothing on the ordinary path`, { timeout: 120000 }, async (t) => {
    const h = await harness(t);
    h.setReader(reader);
    const service = await h.start(live());
    assert.equal((await h.receive(service, "om_lv1", "Remember WORD-lv1. Reply OK.")).status, "received");
    await eventually(() => h.settled("om_lv1"), "the launch to settle");
    const settled = h.settled("om_lv1");
    assert.notEqual(settled.delivery, "sent");
    assert.deepEqual(h.asks, ["claude:p:claude-live"]);
    // The build probe ran in the launch workspace; no session child did.
    assert.equal((await h.probeRecord("version")).baseUrl, null);
    assert.equal(await readFile(join(h.workspace, ".claude-env-probe-session.json"), "utf8").then(() => true, () => false), false);
    assert.equal(h.opened().length, 0);
    assert.deepEqual(h.outbound, []);
    // The durable facts of a launch that never opened: the dispatch is blocked
    // with the adapter's visible code, the launch row ends orphaned (the
    // executor's existing disposition for an open failure: no session proof
    // to confirm a stop against) with no process ever registered.
    assert.deepEqual(h.rows("SELECT code FROM managed_dispatches"), [
      { code: "waiting_credentials" },
    ]);
    assert.deepEqual(h.rows("SELECT state, code FROM managed_launches"), [
      { state: "orphaned", code: "close_unconfirmed" },
    ]);
    // A second source is not a second launch: the orphaned launch keeps the
    // enrollment's launch slot, so the source settles blocked
    // (session_conflict) — again nothing sent and nothing on the ordinary
    // path, and the credential is not read again. A route that met a missing
    // credential does not recover by itself; a recomposition does.
    const second = await h.receive(service, "om_lv2", "Remember WORD-lv2. Reply OK.");
    assert.equal(second.status, "received");
    await eventually(() => h.settled("om_lv2"), "the second source to settle");
    assert.deepEqual(h.settled("om_lv2"), {
      kind: "settled",
      projectId: "p",
      messageId: "om_lv2",
      status: "received",
      delivery: "none",
      state: "blocked",
      code: "session_conflict",
      dispatchId: h.settled("om_lv2").dispatchId,
    });
    assert.deepEqual(h.asks, ["claude:p:claude-live"]);
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.rows("SELECT code FROM managed_dispatches"), [
      { code: "waiting_credentials" },
      { code: "session_conflict" },
    ]);
    assert.deepEqual(h.rows("SELECT state, code FROM managed_launches"), [
      { state: "orphaned", code: "close_unconfirmed" },
    ]);
    assert.deepEqual(h.rows("SELECT role FROM managed_processes"), []);
    // The orphaned launch is what the route's own shutdown sees: closing it
    // is refused as unconfirmed (the executor's existing disposition for an
    // open failure; the ledger keeps the orphan row for recovery to settle).
    await assert.rejects(h.close(service), /shutdown unconfirmed/);
  });

test("a live profile with a present credential: the value reaches the child's environment alone under the reviewed name, is asked once per launch (a second turn keeps the session), and no record carries it", { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const value = "test-value-not-a-secret";
  h.setReader(async () => value);
  const service = await h.start(live());
  assert.equal((await h.receive(service, "om_lv3", "Remember WORD-lv3. Reply OK.")).status, "received");
  await eventually(() => h.settled("om_lv3"), "the live turn to settle");
  assert.equal(h.settled("om_lv3").delivery, "sent");
  assert.deepEqual(h.asks, ["claude:p:claude-live"]);
  const session = await h.probeRecord("session");
  assert.equal(session.baseUrl, gateway);
  assert.equal(session.apiKey, null);
  assert.equal(session.authTokenBytes, Buffer.byteLength(value));
  assert.equal(session.authTokenSha256, sha256(value));
  assert.equal(h.opened()[0].credentialRef, "claude:p:claude-live");
  // The second turn runs on the same owned session: no second launch, no second ask.
  assert.equal((await h.receive(service, "om_lv4", "Remember WORD-lv4. Reply OK.")).status, "received");
  await eventually(() => h.settled("om_lv4"), "the second turn to settle");
  assert.equal(h.settled("om_lv4").delivery, "sent");
  assert.deepEqual(h.asks, ["claude:p:claude-live"]);
  assert.equal(h.opened().length, 1);
  assert.equal(h.outbound.length, 2);
  // The value is nowhere but the child's environment: not in the observed
  // records, not in the outbound text, not in the ledger bytes.
  assert.equal(JSON.stringify(h.events).includes(value), false);
  assert.equal(JSON.stringify(h.outbound).includes(value), false);
  assert.equal((await readFile(h.file)).includes(Buffer.from(value)), false);
});
