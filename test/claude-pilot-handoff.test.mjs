// Design feasibility of the narrowest owner-pilot handoff, on a temporary
// ledger: the pilot anchor project enters the Claude private-chat route only
// through an explicit, durable handoff record, only while its pilot route is
// formally closed, and never for pilot commands or sources sealed before the
// handoff. The real route, ledger, executor and Claude Code CLI run against
// the loopback model; the Core snapshot is a stand-in shaped like the
// read-only production baseline (six retained activations, five closed, the
// last enabled). Nothing here reaches the live gateway, Feishu or production.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  claudeHandoffRecord,
  startManagedClaudeRouting,
} from "../src/managed-claude-routing.mjs";

const claudeExecutable = await (async () => {
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();

const eventually = async (probe, what, timeout = 30000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + what);
};

// The immutable pilot anchor exactly as Core retains it.
const anchor = Object.freeze({
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "cli_fixture",
  ownerId: "ou_owner",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
const pilotSource = (key, i, state = "admitted") => ({
  sourceKey: key,
  eventId: "evt_" + key,
  route: "managed",
  state,
  code: state === "admitted" ? "managed_admitted" : "activation_unconfirmed",
  dispatchId: state === "admitted" ? "dsp_" + i : undefined,
  inputDigest: "d".repeat(64),
});
const activation = (i, workspace, [state, code], key, sourceState) => ({
  activationId: "op_" + i,
  approvalId: ownerPilotApprovalId + (i > 1 ? "-successor-" + i : ""),
  actorId: "ou_owner",
  targetId: "owner",
  profileId: "prof",
  contractVersion: "cv",
  costApprovalId: "cost",
  approvalRevision: 1,
  profileRevision: 1,
  bindingRevision: 0,
  workspaceRealpath: workspace,
  scope: { projectId: "p", channelId: "owner-pilot:" + i, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
  state,
  code,
  enrollmentId: "enr_" + i,
  sources: [pilotSource(key, i, sourceState)],
});
// Read-only production baseline shape: six retained activations, five
// blocked/closed, the last enabled/enabled. SQLite may show every launch
// stopped; Core still says the route is open.
const baseline = (workspace, lastSourceState) =>
  [1, 2, 3, 4, 5]
    .map((i) => activation(i, workspace, ["blocked", "closed"], "om_decision_" + i))
    .concat([
      activation(6, workspace, ["enabled", "enabled"], "om_decision_6", lastSourceState),
    ]);
// The formal closed disposition, as reconcileIndependentHistory and
// reconcileRetiredR8 record it ({...route, state: "blocked", code: "closed"}).
const formallyClosedVariant = (workspace, lastSourceState) =>
  baseline(workspace, lastSourceState).map((a, i, all) =>
    i === all.length - 1 ? { ...a, state: "blocked", code: "closed" } : a,
  );
const snapshotOf = (workspace, activations, extra = {}) => ({
  projects: [
    {
      id: "p",
      status: "active",
      ownerId: "ou_owner",
      appId: "cli_fixture",
      brand: "feishu",
      workspacePath: workspace,
    },
    // A second project without the anchor, for the negative record case.
    {
      id: "q",
      status: "active",
      ownerId: "ou_owner",
      appId: "cli_fixture",
      brand: "feishu",
      workspacePath: join(workspace, "..", "other"),
    },
  ],
  ownerPilotLedger: anchor,
  managedRuntimeRoutes: { version: 1, activations },
  // Sources Core recorded for the owner's private chat before the handoff:
  // ordinary message rows (no managed sourceKey) and ingress events.
  messages: [
    {
      id: "m_old",
      projectId: "p",
      direction: "inbound",
      kind: "message",
      source: {
        eventId: "evt_om_old1",
        messageId: "om_old1",
        chatId: "oc_dm",
        chatType: "p2p",
        actorId: "ou_owner",
        text: "before the handoff",
      },
    },
  ],
  events: [
    {
      id: "p:message:om_old2",
      projectId: "p",
      source: {
        eventId: "evt_om_old2",
        messageId: "om_old2",
        chatId: "oc_dm",
        chatType: "p2p",
        actorId: "ou_owner",
      },
    },
  ],
  ...extra,
});
// The route only asks the Core for snapshots and committed updates.
function standInCore(initial) {
  let current = initial;
  const listeners = new Set();
  return {
    snapshot: () => current,
    subscribeCommitted(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    commit(next) {
      current = next;
      for (const fn of listeners) fn();
    },
  };
}

async function harness(t, build, { executable = claudeExecutable } = {}) {
  assert.ok(claudeExecutable, "Claude Code 2.1.81 is required");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-claude-handoff-")));
  const workspace = join(dir, "private");
  await mkdir(workspace);
  await mkdir(join(dir, "other"));
  const model = await localModel((body) => {
    const wire = JSON.stringify(body.messages);
    return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
  });
  const core = standInCore(snapshotOf(workspace, build(workspace)));
  const file = join(dir, "managed-claude.sqlite"),
    outbound = [];
  const profile = {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract: "You answer the project owner's current Feishu message using only this conversation.",
    endpoint: model.endpoint,
  };
  // The harness owns shutdown: every started route is closed (and its
  // sessions confirmed stopped) while the ledger and the loopback model still
  // exist, before the temporary directory is removed.
  const services = [];
  const start = async (handoff, projectId = "p") => {
    const service = await startManagedClaudeRouting({
      file,
      core,
      projects: [
        {
          projectId,
          ownerId: "ou_owner",
          appId: "cli_fixture",
          chatId: "oc_dm",
          ...(handoff ? { handoff } : {}),
        },
      ],
      profile,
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
  const ledgerClaims = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db
        .prepare("SELECT message_id FROM claude_dm_sources ORDER BY message_id")
        .all()
        .map((r) => r.message_id);
    } finally {
      db.close();
    }
  };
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
    core,
    outbound,
    profile,
    start,
    record: () => claudeHandoffRecord(core.snapshot(), "p"),
    receive: (service, messageId, text) =>
      service.receive("p", event(messageId, text), transport),
    claims: (service, messageId, text) =>
      service.claims("p", "oc_dm", messageId, text),
    ledgerClaims,
  };
}

test("counterexample 1: the last pilot activation is still enabled → no record can be sealed and the route refuses before any ledger opens or any source is claimed, however many processes have stopped", async (t) => {
  const h = await harness(t, (workspace) => baseline(workspace));
  // Staging (record derivation) refuses the live shape.
  assert.throws(() => h.record(), /not formally closed/);
  // A record sealed against the closed variant does not fit the live shape:
  // the activation digest differs and the last route is not closed.
  const sealed = claudeHandoffRecord(
    snapshotOf(h.workspace, formallyClosedVariant(h.workspace)),
    "p",
  );
  await assert.rejects(h.start(sealed), /not formally closed as recorded/);
  assert.equal(existsSync(h.file), false);
  // A closed disposition whose last source is not admitted is not settled
  // either: no record can be derived from it.
  assert.throws(
    () =>
      claudeHandoffRecord(
        snapshotOf(h.workspace, formallyClosedVariant(h.workspace, "unknown")),
        "p",
      ),
    /not formally closed/,
  );
});

test("the anchor project without an explicit record, with a changed anchor, or a record carried for a project without the anchor → refused, no ledger", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  await assert.rejects(h.start(undefined), /explicit Claude handoff record/);
  await assert.rejects(
    h.start({ ...h.record(), anchorDigest: "0".repeat(64) }),
    /anchor changed/,
  );
  await assert.rejects(
    h.start({ ...h.record(), version: "1" }),
    /explicit Claude handoff record/,
  );
  await assert.rejects(h.start(h.record(), "q"), /without the owner pilot anchor/);
  await assert.rejects(
    h.start({ ...h.record(), extra: 1 }),
    /explicit Claude handoff record/,
  );
  assert.equal(existsSync(h.file), false);
});

test("counterexample 2: formally closed → a new verifiable private-chat source enters Claude; pilot commands and every sealed source stay out of this route and are not claimed", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  const service = await h.start(h.record());
  assert.equal(service.status("p").status, "active");
  // The ordinary path's audience test: commands and sealed sources answer
  // false, so that path handles them exactly as before the handoff.
  assert.equal(h.claims(service, "om_cmd", "/cingcing-pilot start"), false);
  assert.equal(h.claims(service, "om_decision_6", "start"), false);
  assert.equal(h.claims(service, "om_old1", "before the handoff"), false);
  assert.equal(h.claims(service, "om_old2", "before the handoff"), false);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  for (const [id, text] of [
    ["om_cmd", "/cingcing-pilot start"],
    ["om_decision_6", "/cingcing-pilot start trial"],
    ["om_old1", "before the handoff"],
    ["om_old2", "before the handoff"],
  ])
    assert.deepEqual(await h.receive(service, id, text), { status: "ignored" });
  assert.deepEqual(h.outbound, []);
  assert.deepEqual(h.ledgerClaims(), []);
  // Only a source that arrived after the handoff is claimed, and the claim is
  // written once, by this route, before the turn.
  const result = await h.receive(
    service,
    "om_new1",
    "Remember WORD-handoff1. Reply OK.",
  );
  assert.deepEqual(result, { status: "received" });
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  assert.equal(h.outbound.length, 1);
  assert.match(h.outbound[0].text, /stored WORD-handoff1/);
  assert.equal(h.outbound[0].receiveId, "oc_dm");
  // A redelivery of the claimed source is a duplicate, never a second turn.
  assert.deepEqual(
    await h.receive(service, "om_new1", "Remember WORD-handoff1. Reply OK."),
    { status: "duplicate" },
  );
  assert.equal(h.outbound.length, 1);
  // The digests are canonical: the same anchor with another key order is
  // still the same anchor.
  const snapshot = h.core.snapshot();
  h.core.commit({
    ...snapshot,
    ownerPilotLedger: Object.fromEntries(Object.entries(anchor).reverse()),
  });
  assert.equal(service.status("p").status, "active");
});

test("a later non-closed pilot activation withdraws eligibility: the binding retires, new sources return to the ordinary path, the Claude claim stays durable", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  const service = await h.start(h.record());
  await h.receive(service, "om_new1", "Remember WORD-handoff2. Reply OK.");
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  // The pilot route is enabled again (a new activation, or the last one
  // reopened): the reviewed history no longer matches.
  h.core.commit(snapshotOf(h.workspace, baseline(h.workspace)));
  await eventually(() => service.status("p").status === "retired", "retirement");
  assert.equal(h.claims(service, "om_new2", "hello"), false);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  assert.deepEqual(await h.receive(service, "om_new2", "hello"), { status: "ignored" });
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
});

test("a profile whose executable cannot be opened is refused at composition, before any ledger opens", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace), {
    executable: "/nonexistent/claude",
  });
  await assert.rejects(h.start(h.record()), /executable unavailable/);
  assert.equal(existsSync(h.file), false);
});
