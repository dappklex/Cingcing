// The switch receipt (claude-handover-switched.json) is a derived record: the
// decision lives in Core. Drill: the trusted writer decided and the receipt
// never reached the stage. Re-running the switch then refuses before any write
// (the handover is already in effect), record-candidate does not accept the
// unavailable pilot start without the receipt, and the receipt is re-issued by
// reconciling Core's record with the writer's own view only — the same entry,
// no second decision. No host, model or Feishu.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAtomicPlugin } from "../src/main.mjs";
import { Store } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { ownerPilotHandoverInEffect } from "../src/managed-owner-pilot-handover.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  claudeHandoverProposal,
  claudeHandoverSwitchReceiptRefusal,
  claudeHandoverSwitchRefusal,
  pilotStartCurrent,
  readSwitched,
  switchedFile,
} from "../scripts/release/claude-handover-proposal.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const profile = {
  id: "claude-fixture",
  provider: "claude",
  mode: "fixture",
  executable: process.execPath,
  model: "m",
  contractVersion: "claude-dm-v1",
  contract: "c",
  endpoint: "http://127.0.0.1:9",
};

// A temporary site as the switch step finds it (the same shape as
// claude-handover-switch.test.mjs): the settled v6 ledger beside a Core file
// with the anchor, the formally closed route and the owner's private callback.
async function site(t) {
  const f = await fixture(t);
  await f.seed();
  const root = f.domain.actualRoot;
  const workspace = join(f.base, "workspace");
  const ledgerFile = join(root, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','FAKE-OWNER');
    INSERT INTO channels VALUES('p','${ownerPilotChannelId}','private','FAKE-OWNER');
    INSERT INTO conversations VALUES('c','p','${ownerPilotChannelId}','FAKE-OWNER');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'FAKE-OWNER',1,?,'prof',0)").run(ownerPilotApprovalId, workspace);
  db.prepare("INSERT INTO managed_launches VALUES('l','e','FAKE-OWNER',?,'stopped','closed','receipt:stopped')").run(workspace);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    chatId: "oc_dm",
    appId: "FAKE-APP",
    ownerId: "FAKE-OWNER",
    bindingRevision: 0,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const history = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    approvalRevision: 1,
    scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: "FAKE-OWNER",
    endpoint: { endpointId: "FAKE-APP", appId: "FAKE-APP", brand: "feishu", ownerId: "FAKE-OWNER" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspace,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "e",
    sources: [
      { sourceKey: "om_decision_1", eventId: "evt_1", inputDigest: "d".repeat(64), route: "managed", state: "admitted", code: "managed_admitted", dispatchId: "dsp_1" },
    ],
  };
  const file = join(root, "state.json");
  const store = new Store(file);
  await store.load();
  await store.transact((s) => {
    s.messages.push({
      id: randomUUID(),
      projectId: "p",
      direction: "inbound",
      kind: "decision",
      target: { id: "owner", terminalHandle: "t", worktreeId: "w", workspacePath: workspace, harness: "codex" },
      status: "received",
      createdAt: 1,
      source: {
        eventId: "evt_decision",
        messageId: "om_decision",
        chatId: "oc_dm",
        actorId: "FAKE-OWNER",
        value: { projectId: "p", decisionId: "dec_1", version: 1, choice: "start" },
      },
    });
  });
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, "utf8")),
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: { version: 1, activations: [history] },
    }),
    { mode: 0o600 },
  );
  const proposalFile = join(root, "claude-proposal.json");
  writeFileSync(proposalFile, JSON.stringify({ version: 1, projectId: "p", profile }));
  const disk = async () => JSON.parse(readFileSync(file, "utf8"));
  const derive = async () =>
    claudeHandoverProposal({
      file: proposalFile,
      state: await disk(),
      projectId: "p",
      settlement: pilotSettlement({ ledgerFile, state: await disk(), projectId: "p" }),
    });
  const activate = async (claude) => {
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {},
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
        managedClaudeRouting: claude,
      },
      { native: null, orca: { async workspaces() { return []; }, async send() { return { status: "input_accepted" }; } } },
    );
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    const call = (name, input = { projectId: "p" }) => f.handlers.get(name)(input);
    return {
      snapshot: () => call("snapshot"),
      decide: () => call("decide-owner-pilot-claude-handover"),
      async close() {
        await plugin.close();
        f.handle = null;
      },
    };
  };
  return { root, file, ledgerFile, proposalFile, disk, derive, activate };
}

test("a lost switch receipt is re-issued by reconciling Core's record with the writer's view; nothing is decided twice", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const stage = join(s.root, "stage");
  const derived = await s.derive();
  const { handover } = derived;
  const a = await s.activate({ projects: derived.proposal.projects, profile });
  try {
    // The switch step as the publisher runs it, with the receipt present.
    const check = async (switched) => {
      const state = await s.disk();
      return claudeHandoverSwitchRefusal({
        handover,
        state,
        settlement: pilotSettlement({ ledgerFile: s.ledgerFile, state, projectId: "p" }),
        snapshot: await a.snapshot(),
        switched,
      });
    };
    assert.equal(await check(null), null);
    const entry = await a.decide();
    assert.deepEqual(entry.routing, { status: "composed" });
    const ledgerBefore = sha(readFileSync(s.ledgerFile));
    const record = (await s.disk()).ownerPilotClaudeHandover;
    const { routing, ...persisted } = entry;
    assert.deepEqual(record, { version: 1, projectId: "p", handovers: [persisted] });
    // The receipt never reached the stage. Run again: refused before any write.
    assert.equal(existsSync(join(stage, switchedFile)), false);
    assert.equal(readSwitched(stage), null);
    const again = await check(readSwitched(stage));
    assert.equal(again.code, "owner_pilot_handover_in_effect");
    // record-candidate does not accept the unavailable start without the receipt.
    assert.equal(pilotStartCurrent(await a.snapshot(), { handover, switched: null }).code, "PILOT_START_UNAVAILABLE");
    // Reconcile only: Core's record and the writer's view re-issue the receipt.
    const live = ownerPilotHandoverInEffect(await s.disk(), "p");
    assert.deepEqual(
      { projectId: "p", ...live },
      { projectId: "p", decidedAt: entry.decidedAt, notBefore: entry.notBefore, anchorDigest: handover.anchorDigest, activationsDigest: handover.activationsDigest },
    );
    const reissued = { stage, runtimeId: "fixture", sqliteId: "fixture", entry: { projectId: "p", ...live }, decided: true };
    assert.equal(
      claudeHandoverSwitchReceiptRefusal({ handover, entry: reissued.entry, state: await s.disk(), snapshot: await a.snapshot() }),
      null,
    );
    // A re-issued receipt that differs from the writer's view is not accepted.
    assert.equal(
      pilotStartCurrent(await a.snapshot(), { handover, switched: { ...reissued, entry: { ...reissued.entry, decidedAt: entry.decidedAt + 1 } } }).code,
      "PILOT_START_UNAVAILABLE",
    );
    assert.equal(pilotStartCurrent(await a.snapshot(), { handover, switched: reissued }), null);
    // The decision was not repeated: the same record, the same entry when asked.
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, record);
    assert.deepEqual(await a.decide(), entry);
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, record);
    // The reconciliation read only: the ledger bytes are as the writer left them.
    assert.equal(sha(readFileSync(s.ledgerFile)), ledgerBefore);
  } finally {
    await a.close();
  }
});
