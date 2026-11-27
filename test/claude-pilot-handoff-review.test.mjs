// Independent re-verification of the owner-pilot handoff (implementer commit
// 326ffb9): the anchor project enters the Claude private-chat route only through
// an explicit handoff record, only while every pilot activation of the project
// is formally closed, and never for pilot commands or sources sealed before
// the handoff. Real route, ledger, executor and Claude Code CLI against the
// loopback model; the Core snapshot is a stand-in. Nothing reaches the live
// gateway, Feishu or production.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import {
  ownerPilotApprovalId,
  ownerRenewalApprovalId,
  ownerSuccessorApprovalId,
  retiredR8Route,
} from "../src/managed-owner-pilot-contract.mjs";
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
const pilotSource = (key, i) => ({
  sourceKey: key,
  eventId: "evt_" + key,
  route: "managed",
  state: "admitted",
  code: "managed_admitted",
  dispatchId: "dsp_" + i,
  inputDigest: "d".repeat(64),
});
const closedActivation = (i, workspace) => ({
  activationId: "op_" + i,
  approvalId: i === 1 ? ownerPilotApprovalId : i === 2 ? ownerSuccessorApprovalId : ownerPilotApprovalId + "-login-renewal-" + (i - 1),
  actorId: "ou_owner",
  scope: { projectId: "p", channelId: "owner-pilot:" + i, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
  state: "blocked",
  code: "closed",
  enrollmentId: "enr_" + i,
  sources: [pilotSource("om_decision_" + i, i)],
});
const r8OperationId =
  "successor.1700000000000." + "b".repeat(64) + ".123e4567-e89b-42d3-a456-426614174000." + "c".repeat(64);
// The live read-only shape: five closed, the last Core entry still enabled.
const r8Enabled = (workspace) => [
  ...[1, 2, 3, 4, 5].map((i) => closedActivation(i, workspace)),
  {
    ...closedActivation(6, workspace),
    approvalId: ownerRenewalApprovalId,
    activationId: r8OperationId,
    state: "enabled",
    code: "enabled",
    sources: [{ sourceKey: "om_decision_6", eventId: "evt_om_decision_6", state: "pending" }],
  },
];
const partlyClosed = (workspace) => [
  closedActivation(1, workspace),
  { ...closedActivation(2, workspace), state: "enabled", code: "enabled" },
];
const formallyClosed = (workspace) => [1, 2, 3, 4, 5, 6].map((i) => closedActivation(i, workspace));

const snapshotOf = (workspace, activations, extra = {}) => ({
  projects: [
    { id: "p", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: workspace },
    { id: "q", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: join(workspace, "..", "other") },
  ],
  ownerPilotLedger: anchor,
  managedRuntimeRoutes: { version: 1, activations },
  // Sources Core recorded for the owner's private chat before the handoff.
  messages: [
    {
      id: "m_old",
      projectId: "p",
      direction: "inbound",
      kind: "message",
      source: { eventId: "evt_om_old1", messageId: "om_old1", chatId: "oc_dm", chatType: "p2p", actorId: "ou_owner", text: "before the handoff" },
    },
  ],
  events: [
    {
      id: "p:message:om_old2",
      projectId: "p",
      source: { eventId: "evt_om_old2", messageId: "om_old2", chatId: "oc_dm", chatType: "p2p", actorId: "ou_owner" },
    },
  ],
  ...extra,
});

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

async function harness(t, build, extra = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-review-handoff-")));
  const workspace = join(dir, "private");
  await mkdir(workspace);
  await mkdir(join(dir, "other"));
  const model = await localModel((body) => {
    const wire = JSON.stringify(body.messages);
    return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
  });
  const core = standInCore(snapshotOf(workspace, build(workspace), extra));
  const file = join(dir, "managed-claude.sqlite");
  const outbound = [];
  const profile = {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable: claudeExecutable,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract: "You answer the project owner's current Feishu message using only this conversation.",
    endpoint: model.endpoint,
  };
  const services = [];
  const start = async (binding) => {
    const service = await startManagedClaudeRouting({
      file,
      core,
      projects: [binding],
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
  const event = (messageId, text, chatId = "oc_dm") =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        app_id: "cli_fixture",
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: messageId,
          chat_id: chatId,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      },
      "FAKE-BOT",
    );
  const ledgerClaims = () => {
    if (!existsSync(file)) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT message_id FROM claude_dm_sources ORDER BY message_id").all().map((r) => r.message_id);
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
  const binding = (extra = {}) => ({ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", ...extra });
  return {
    dir,
    workspace,
    file,
    core,
    outbound,
    start,
    binding,
    record: () => claudeHandoffRecord(core.snapshot(), "p"),
    receive: (service, messageId, text, chatId) =>
      service.receive("p", event(messageId, text, chatId), transport),
    claims: (service, messageId, text, chatId = "oc_dm") =>
      service.claims("p", chatId, messageId, text),
    ledgerClaims,
  };
}

const requiresCli = (t) => {
  if (!claudeExecutable) {
    t.skip("Claude Code 2.1.81 is required");
    return false;
  }
  return true;
};

// Core history for the R8 shape: two operations, the last being the renewal
// whose route Core still shows as enabled.
const r8History = {
  ownerPilotSuccessor: { operationId: "op_2" },
  ownerPilotRenewal: { operationId: r8OperationId },
};

test(
  "REVIEW-FACT H2 isolation: last Core entry enabled, partly closed, or no record → refused at composition before any ledger opens, with or without a record sealed against the closed shape",
  async (t) => {
    if (!requiresCli(t)) return;
    const shapes = {
      "last Core entry still enabled": [r8Enabled, r8History],
      "only partly closed": [partlyClosed, {}],
    };
    for (const [label, [build, extra]] of Object.entries(shapes)) {
      const h = await harness(t, build, extra);
      if (label === "last Core entry still enabled")
        assert.ok(retiredR8Route(h.core.snapshot(), r8OperationId), "the host's successor predicate would offer a new pilot turn here");
      assert.throws(() => h.record(), /not formally closed/, label);
      // No record: the anchor project needs one.
      await assert.rejects(h.start(h.binding()), /explicit Claude handoff record/, label);
      // A record sealed against the closed shape does not fit this shape.
      const sealed = claudeHandoffRecord(
        snapshotOf(h.workspace, formallyClosed(h.workspace)),
        "p",
      );
      await assert.rejects(h.start(h.binding({ handoff: sealed })), /not formally closed as recorded/, label);
      assert.equal(existsSync(h.file), false, label);
    }
    // Fully closed without a record: still refused.
    const closed = await harness(t, formallyClosed);
    await assert.rejects(closed.start(closed.binding()), /explicit Claude handoff record/);
    assert.equal(existsSync(closed.file), false);
    // A record for a project without the anchor is refused.
    await assert.rejects(
      closed.start({ projectId: "q", ownerId: "ou_owner", appId: "cli_fixture", handoff: closed.record() }),
      /without the owner pilot anchor/,
    );
    assert.equal(existsSync(closed.file), false);
  },
);

test(
  "REVIEW-FACT H2 positive: formally closed + record → a new private source runs exactly one turn; commands and sealed sources are neither claimed nor executed; a later open activation retires the route",
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    const service = await h.start(h.binding({ chatId: "oc_dm", handoff: h.record() }));
    assert.equal(service.status("p").status, "active");
    for (const [id, text] of [
      ["om_cmd", "/cingcing-pilot 恢复这次零提交试验"],
      ["om_decision_3", "/cingcing-pilot start trial"],
      ["om_old1", "before the handoff"],
      ["om_old2", "before the handoff"],
    ]) {
      assert.equal(h.claims(service, id, text), false, id);
      assert.deepEqual(await h.receive(service, id, text), { status: "ignored" }, id);
    }
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.ledgerClaims(), []);
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review1. Reply OK."), { status: "received" });
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
    assert.equal(h.outbound.length, 1);
    assert.match(h.outbound[0].text, /stored WORD-review1/);
    assert.equal(h.outbound[0].receiveId, "oc_dm");
    // Redelivery: duplicate, never a second turn.
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review1. Reply OK."), { status: "duplicate" });
    assert.equal(h.outbound.length, 1);
    // The pilot route opens again (new activation): eligibility is withdrawn.
    h.core.commit(snapshotOf(h.workspace, r8Enabled(h.workspace)));
    await eventually(() => service.status("p").status === "retired", "retirement");
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(await h.receive(service, "om_new2", "hello"), { status: "ignored" });
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  },
);

test(
  "REVIEW-FACT H2 audience: a handoff binding without chatId claims and runs a private source from a chat that is not the anchor's; a chatId different from the anchor's claims the anchor chat's sources and answers ignored (never the ordinary path)",
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    // (a) chatId omitted: the anchor's chat is not derived from the anchor.
    const omitted = await harness(t, formallyClosed);
    const a = await omitted.start(omitted.binding({ handoff: omitted.record() }));
    try {
      assert.equal(omitted.claims(a, "om_other_chat", "hello", "oc_other"), true);
      assert.deepEqual(await omitted.receive(a, "om_other_chat", "Remember WORD-review2. Reply OK.", "oc_other"), { status: "received" });
      assert.equal(omitted.outbound.length, 1);
      assert.equal(omitted.outbound[0].receiveId, "oc_other");
    } finally {
      await a.close().catch(() => {});
    }
    // (b) chatId different from the anchor's: the owner's anchor-chat sources
    // are claimed by the audience test and then ignored by the route.
    const wrong = await harness(t, formallyClosed);
    const b = await wrong.start(wrong.binding({ chatId: "oc_other", handoff: wrong.record() }));
    try {
      assert.equal(wrong.claims(b, "om_dm_1", "hello", "oc_dm"), true);
      assert.deepEqual(await wrong.receive(b, "om_dm_1", "Remember WORD-review3. Reply OK.", "oc_dm"), { status: "ignored" });
      assert.deepEqual(wrong.outbound, []);
      assert.deepEqual(wrong.ledgerClaims(), []);
    } finally {
      await b.close().catch(() => {});
    }
  },
);

test(
  "REVIEW H2 audience desired: the handoff binding's chat is the anchor's chat — a wrong chatId is refused at composition and an omitted one is derived from the anchor, so no other private chat is claimed",
  { timeout: 180000, todo: "326ffb9: pilotHandoff pins the anchor by digest but never compares the binding's chatId with anchor.chatId; claims() ignores chatId" },
  async (t) => {
    if (!requiresCli(t)) return;
    const wrong = await harness(t, formallyClosed);
    await assert.rejects(wrong.start(wrong.binding({ chatId: "oc_other", handoff: wrong.record() })), /anchor|chat/i);
    assert.equal(existsSync(wrong.file), false);
    const omitted = await harness(t, formallyClosed);
    const a = await omitted.start(omitted.binding({ handoff: omitted.record() }));
    try {
      assert.equal(omitted.claims(a, "om_other_chat", "hello", "oc_other"), false);
      assert.deepEqual(await omitted.receive(a, "om_other_chat", "Remember WORD-review4. Reply OK.", "oc_other"), { status: "ignored" });
      assert.deepEqual(omitted.outbound, []);
    } finally {
      await a.close().catch(() => {});
    }
  },
);

test(
  "REVIEW H2 withdrawal desired: a withdrawal through the trusted entry drains the route first, keeps durable claims and unknown turns, and returns new private sources to the ordinary path; a later re-handoff needs a new record",
  { timeout: 180000, todo: "326ffb9: the handoff record lives in the composition proposal, not in Core state; there is no trusted write/withdraw entry and main.mjs still allows a pilot restart during the handoff" },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    const service = await h.start(h.binding({ chatId: "oc_dm", handoff: h.record() }));
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review5. Reply OK."), { status: "received" });
    // Withdrawal (whatever trusted entry records it) must retire and drain
    // before the project is released, and must not abandon an in-flight turn.
    // The entry and the record do not exist yet: this cannot be driven.
    assert.equal(typeof service.withdraw, "function");
  },
);
