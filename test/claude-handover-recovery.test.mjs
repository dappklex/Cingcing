// Pure ledger proof for Claude handover withdrawal: no CLI, model or Feishu.
// A missing or replaced ledger is not an empty ledger, and a successful
// restart must still verify the same physical file before it may drain.
import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { requireManagedClaudeLedger } from "../src/managed-claude-routing.mjs";
import { suspendedClaudeDisposition } from "../src/main.mjs";

const decidedAt = 1_764_000_000_000;
const anchor = {
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "cli_fixture",
  ownerId: "ou_owner",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
};
const activation = {
  activationId: "op_1",
  approvalId: ownerPilotApprovalId,
  approvalRevision: 1,
  scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  actorId: "ou_owner",
  endpoint: {
    endpointId: "cli_fixture",
    appId: "cli_fixture",
    brand: "feishu",
    ownerId: "ou_owner",
  },
  targetId: "owner",
  bindingRevision: 0,
  workspaceRealpath: "",
  profileId: "prof",
  profileRevision: 1,
  contractVersion: "cv",
  costApprovalId: "cost",
  state: "blocked",
  code: "closed",
  enrollmentId: "enr_1",
  sources: [
    {
      sourceKey: "om_decision_1",
      eventId: "evt_1",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dsp_1",
    },
  ],
};
const handoff = {
  version: 1,
  anchorDigest: handoverDigest(anchor),
  activationsDigest: handoverDigest([activation]),
};

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "claude-handover-recovery-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = {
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
    ownerPilotLedger: anchor,
    managedRuntimeRoutes: { version: 1, activations: [activation] },
    ownerPilotClaudeHandover: {
      version: 1,
      projectId: "p",
      handovers: [
        {
          decidedAt,
          notBefore: decidedAt,
          anchorDigest: handoff.anchorDigest,
          activationsDigest: handoff.activationsDigest,
        },
      ],
    },
  };
  const file = join(root, "managed-claude.sqlite");
  const create = () => {
    const proof = requireManagedClaudeLedger(file, { createLedger: true });
    const store = new ConversationStore(file, { claudeRouting: true });
    try {
      const fileId = store.certifyClaudeLedgerIdentity();
      assert.ok(fileId);
      assert.equal(proof.fileId ?? fileId, fileId);
      return { store, fileId };
    } catch (error) {
      store.close();
      throw error;
    }
  };
  return { root, workspace, state, file, create };
}

test("a first ledger creation is persisted, verified after restart, and can drain", async (t) => {
  const h = await setup(t);
  const first = h.create();
  first.store.close();
  assert.equal(existsSync(h.file), true);

  const proof = requireManagedClaudeLedger(h.file);
  assert.match(proof.fileId, /^[a-f0-9]{64}$/);
  const restarted = new ConversationStore(h.file, { claudeRouting: true });
  try {
    assert.equal(restarted.claudeLedgerIdentity(), proof.fileId);
    assert.deepEqual(restarted.claudeDrainState("p").status, "drained");
  } finally {
    restarted.close();
  }
});

test("a ledger deleted after it ran is not treated as a never-created ledger", async (t) => {
  const h = await setup(t);
  h.create().store.close();
  await rm(h.file);
  assert.throws(() => requireManagedClaudeLedger(h.file), {
    code: "claude_handover_drain_unconfirmed",
  });
  assert.equal(existsSync(h.file), false);
});

test("a replaced ledger path is refused even when its database rows look valid", async (t) => {
  const h = await setup(t);
  h.create().store.close();
  const replacement = join(h.root, "replacement.sqlite");
  await copyFile(h.file, replacement);
  await rename(replacement, h.file);
  assert.throws(() => requireManagedClaudeLedger(h.file), {
    code: "claude_handover_drain_unconfirmed",
  });
});

test("an existing ledger without the physical certificate is unconfirmed", async (t) => {
  const h = await setup(t);
  new ConversationStore(h.file, { claudeRouting: true }).close();
  assert.throws(() => requireManagedClaudeLedger(h.file), {
    code: "claude_handover_drain_unconfirmed",
  });
});

test("an uncheckpointed ledger sidecar cannot pass restart verification", async (t) => {
  const h = await setup(t);
  h.create().store.close();
  await writeFile(h.file + "-wal", "");
  assert.throws(() => requireManagedClaudeLedger(h.file), {
    code: "claude_handover_drain_unconfirmed",
  });
});

test("a failed first creation leaves no certificate that would pass as an empty ledger", async (t) => {
  const h = await setup(t);
  await mkdir(h.file);
  assert.throws(
    () => requireManagedClaudeLedger(h.file, { createLedger: true }),
    {
      code: "claude_handover_drain_unconfirmed",
    },
  );
  await rm(h.file, { recursive: true });
  assert.throws(() => requireManagedClaudeLedger(h.file), {
    code: "claude_handover_drain_unconfirmed",
  });
  assert.equal(existsSync(h.file), false);
});

test("withdrawal refuses while the verified ledger still has an active session", async (t) => {
  const h = await setup(t);
  h.create().store.close();
  const db = new DatabaseSync(h.file);
  try {
    db.exec(`
      INSERT INTO agents(project,id) VALUES('p','claude');
      INSERT INTO channels(project,id,kind,main_agent)
      VALUES('p','dm:oc_dm','private','claude');
      INSERT INTO conversations(id,project,channel,agent)
      VALUES('c_p','p','dm:oc_dm','claude');
      INSERT INTO owned_sessions(
        id,conversation,provider,provider_session,capability_version,generation,
        contract_version,runtime_owner,ownership_epoch,creation_receipt,origin,
        access_mode,channel_kind,state,contract_receipt,stop_receipt
      ) VALUES(
        's_p','c_p','claude','provider-session','claude-dm-v1',1,
        'claude-dm-v1','claude-dm-a',1,'creation-receipt','new-owned',
        'read-only','private','active','contract-receipt',NULL
      );
    `);
  } finally {
    db.close();
  }
  const proof = requireManagedClaudeLedger(h.file);
  assert.ok(proof.fileId);
  const restarted = new ConversationStore(h.file, { claudeRouting: true });
  try {
    assert.deepEqual(restarted.claudeDrainState("p").counts, {
      activeSessions: 1,
      unsettledTurns: 0,
      activeLaunches: 0,
      unexitedProcesses: 0,
      reservations: 0,
      pendingOutbox: 0,
    });
    assert.equal(restarted.claudeDrainState("p").status, "unconfirmed");
  } finally {
    restarted.close();
  }
});

test("a handover suspension fences only its anchor chat while old claims remain duplicates", () => {
  const anchors = new Map([["p", "oc_dm"]]);
  const disposition = (
    chatId,
    { retained = false, occupied = true, text = "hello" } = {},
  ) =>
    suspendedClaudeDisposition({
      anchors,
      projectId: "p",
      chatId,
      occupied,
      retained,
      text,
    });
  assert.deepEqual(disposition("oc_dm"), { claimed: true, notice: true });
  assert.deepEqual(disposition("oc_other"), { claimed: false, notice: false });
  assert.deepEqual(disposition("oc_other", { retained: true }), {
    claimed: true,
    notice: false,
  });
  assert.deepEqual(
    disposition("oc_dm", {
      text: "/cingcing-pilot start",
    }),
    { claimed: false, notice: false },
  );
});
