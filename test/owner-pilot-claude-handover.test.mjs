// Core validation of the persistent owner-pilot → Claude handover record, on
// a temporary Core file: the anchor and the closed activation history are kept
// as production retains them; the record is appended only by the trusted
// decision against a formally closed route, never rewritten, and withdrawn
// only by appending the withdrawal. Nothing here reaches production.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  handoverDigest,
  ownerPilotHandoverInEffect,
  ownerPilotHandoverProof,
  ownerPilotHandoverRefusal,
  withdrawOwnerPilotHandover,
} from "../src/managed-owner-pilot-handover.mjs";

const anchor = Object.freeze({
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "cli_fixture",
  ownerId: "ou_owner",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
const activation = (workspace, [state, code, enrollmentId, source]) => ({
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
  workspaceRealpath: workspace,
  profileId: "prof",
  profileRevision: 1,
  contractVersion: "cv",
  costApprovalId: "cost",
  state,
  code,
  enrollmentId,
  sources: source ? [source] : [],
});
const admitted = {
  sourceKey: "om_decision_1",
  eventId: "evt_1",
  inputDigest: "d".repeat(64),
  route: "managed",
  state: "admitted",
  code: "managed_admitted",
  dispatchId: "dsp_1",
};
const T0 = 1764000000000;
async function harness(t, variant) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-handover-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(
    file,
    JSON.stringify({
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: {
        version: 1,
        activations: [activation(dir, variant)],
      },
    }),
    { mode: 0o600 },
  );
  const store = new Store(file);
  await store.load();
  return { store, file, state: () => store.snapshot() };
}
const closed = ["blocked", "closed", "enr_1", admitted];
const enabled = ["enabled", "enabled", "enr_1", admitted];

test("a formally closed anchor project: the trusted decision appends a validated record that persists, names the anchor and refuses the pilot", async (t) => {
  const h = await harness(t, closed);
  assert.equal(ownerPilotHandoverInEffect(h.state(), "p"), null);
  const proof = ownerPilotHandoverProof(h.state(), "p");
  assert.equal(proof.anchorDigest, handoverDigest(anchor));
  assert.equal(
    proof.activationsDigest,
    handoverDigest(h.state().managedRuntimeRoutes.activations),
  );
  assert.equal(ownerPilotHandoverRefusal(h.state(), "p"), null);
  const entry = await h.store.transact((state) =>
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0 + 1000, notBefore: T0 }),
  );
  assert.deepEqual(entry, {
    decidedAt: T0 + 1000,
    notBefore: T0,
    anchorDigest: proof.anchorDigest,
    activationsDigest: proof.activationsDigest,
  });
  const live = ownerPilotHandoverInEffect(h.state(), "p");
  assert.equal(live.notBefore, T0);
  assert.equal(ownerPilotHandoverInEffect(h.state(), "q"), null);
  assert.equal(ownerPilotHandoverRefusal(h.state(), "p")?.code, "owner_pilot_handed_over");
  // Reloaded from disk: the record is persistent state, validated on load.
  const reloaded = new Store(h.file);
  await reloaded.load();
  assert.deepEqual(ownerPilotHandoverInEffect(reloaded.snapshot(), "p"), live);
  // While in effect, no pilot activation may be added for the project.
  await assert.rejects(
    h.store.transact((state) => {
      state.managedRuntimeRoutes.activations.push({
        ...activation(dirOf(h.state()), closed),
        activationId: "op_2",
        approvalId: ownerPilotApprovalId + "-successor-1",
        scope: { projectId: "p", channelId: "owner-pilot:x", agentId: "owner" },
        state: "activating",
        code: "activation_pending",
        enrollmentId: null,
        sources: [],
      });
    }),
    (error) => error.code === "MANAGED_ROUTE_INVALID",
  );
});
const dirOf = (state) => state.managedRuntimeRoutes.activations[0].workspaceRealpath;

test("refusals: a route not formally closed, a decision that is not epoch milliseconds, a second decision while in effect, and every tampered or rewritten record", async (t) => {
  const open = await harness(t, enabled);
  assert.throws(() => ownerPilotHandoverProof(open.state(), "p"), /not formally closed/);
  await assert.rejects(
    open.store.transact((state) =>
      decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0, notBefore: T0 }),
    ),
    /not formally closed/,
  );
  const h = await harness(t, closed);
  const invalid = "OWNER_PILOT_HANDOVER_INVALID";
  const mismatch = "owner_pilot_handover_project_mismatch";
  for (const [decision, code] of [
    [{ projectId: "p", decidedAt: T0, notBefore: T0 + 1 }, invalid],
    [{ projectId: "p", decidedAt: "1764000000000", notBefore: T0 }, invalid],
    // Another project is refused by name, before any proof is derived.
    [{ projectId: "q", decidedAt: T0, notBefore: T0 }, mismatch],
  ])
    await assert.rejects(
      h.store.transact((state) => decideOwnerPilotHandover(state, decision)),
      (error) => error.code === code,
    );
  const proof = ownerPilotHandoverProof(h.state(), "p");
  const record = (entry) => ({ version: 1, projectId: "p", handovers: [entry] });
  for (const bad of [
    record({ decidedAt: T0, notBefore: T0, ...proof, anchorDigest: "0".repeat(64) }),
    record({ decidedAt: T0, notBefore: T0, ...proof, activationsDigest: "0".repeat(64) }),
    record({ ...record({ decidedAt: T0, notBefore: T0, ...proof }), version: 2 }),
    record({ decidedAt: T0, notBefore: T0 + 1, ...proof }),
    record({ decidedAt: T0, ...proof }),
    record({ decidedAt: T0, notBefore: T0, ...proof, extra: 1 }),
    record({ decidedAt: T0, notBefore: T0, ...proof, withdrawnAt: T0 - 1 }),
  ])
    await assert.rejects(
      h.store.transact((state) => {
        state.ownerPilotClaudeHandover = bad;
      }),
      (error) => error.code === "OWNER_PILOT_HANDOVER_INVALID",
    );
  assert.equal(h.state().ownerPilotClaudeHandover, undefined);
  await h.store.transact((state) =>
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0, notBefore: T0 }),
  );
  // A second decision while one is in effect is refused, by the trusted
  // helper and by Core itself.
  await assert.rejects(
    h.store.transact((state) =>
      decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0 + 1, notBefore: T0 + 1 }),
    ),
    (error) => error.code === "owner_pilot_handover_in_effect",
  );
  await assert.rejects(
    h.store.transact((state) => {
      state.ownerPilotClaudeHandover.handovers.push({
        decidedAt: T0 + 1,
        notBefore: T0 + 1,
        ...proof,
      });
    }),
    (error) => error.code === "OWNER_PILOT_HANDOVER_INVALID",
  );
  // The record never disappears and its fixed fields never change.
  for (const mutate of [
    (state) => { delete state.ownerPilotClaudeHandover; },
    (state) => { state.ownerPilotClaudeHandover.handovers[0].notBefore = T0 - 1; },
    (state) => { state.ownerPilotClaudeHandover.handovers[0].decidedAt = T0 + 5; },
    (state) => { state.ownerPilotClaudeHandover.projectId = "q"; },
  ])
    await assert.rejects(
      h.store.transact(mutate),
      (error) => error.code === "OWNER_PILOT_HANDOVER_INVALID",
    );
});

test("withdrawal appends to the current entry only, keeps every earlier decision, and lets a later decision be appended only against a formally closed route", async (t) => {
  const h = await harness(t, closed);
  await assert.rejects(
    h.store.transact((state) => withdrawOwnerPilotHandover(state, "p", T0)),
    (error) => error.code === "owner_pilot_handover_not_in_effect",
  );
  await h.store.transact((state) =>
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0, notBefore: T0 }),
  );
  const first = h.state().ownerPilotClaudeHandover.handovers[0];
  for (const at of [T0 - 1, "1764000001000", undefined])
    await assert.rejects(
      h.store.transact((state) => withdrawOwnerPilotHandover(state, "p", at)),
      (error) => error.code === "owner_pilot_handover_not_in_effect" || error.code === "OWNER_PILOT_HANDOVER_INVALID",
    );
  const withdrawn = await h.store.transact((state) =>
    withdrawOwnerPilotHandover(state, "p", T0 + 1000),
  );
  assert.equal(withdrawn.withdrawnAt, T0 + 1000);
  assert.equal(ownerPilotHandoverInEffect(h.state(), "p"), null);
  assert.equal(ownerPilotHandoverRefusal(h.state(), "p"), null);
  const reloaded = new Store(h.file);
  await reloaded.load();
  assert.equal(ownerPilotHandoverInEffect(reloaded.snapshot(), "p"), null);
  // The withdrawn decision is history: it is never rewritten or withdrawn twice.
  for (const mutate of [
    (state) => { state.ownerPilotClaudeHandover.handovers[0].withdrawnAt = T0 + 2000; },
    (state) => { delete state.ownerPilotClaudeHandover.handovers[0].withdrawnAt; },
  ])
    await assert.rejects(
      h.store.transact(mutate),
      (error) => error.code === "OWNER_PILOT_HANDOVER_INVALID",
    );
  await assert.rejects(
    h.store.transact((state) => withdrawOwnerPilotHandover(state, "p", T0 + 3000)),
    (error) => error.code === "owner_pilot_handover_not_in_effect",
  );
  // A later decision is appended after the withdrawal, with the original kept.
  await h.store.transact((state) =>
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0 + 2000, notBefore: T0 + 1500 }),
  );
  const [kept, second] = h.state().ownerPilotClaudeHandover.handovers;
  assert.deepEqual(kept, { ...first, withdrawnAt: T0 + 1000 });
  assert.equal(second.notBefore, T0 + 1500);
  assert.deepEqual(ownerPilotHandoverInEffect(h.state(), "p"), second);
  // A decision dated before the withdrawal it follows is not a record.
  const other = await harness(t, closed);
  await other.store.transact((state) =>
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0 + 2000, notBefore: T0 }),
  );
  await other.store.transact((state) =>
    withdrawOwnerPilotHandover(state, "p", T0 + 3000),
  );
  await assert.rejects(
    other.store.transact((state) =>
      decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T0 + 2500, notBefore: T0 + 2500 }),
    ),
    (error) => error.code === "OWNER_PILOT_HANDOVER_INVALID",
  );
});
