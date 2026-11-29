// E1: the 2be54ff necessity, behaviorally. The p3 fixture's baked routing
// handoff rides the activations' workspaceRealpath surfaces: the isolation
// rewrite re-points every workspace (each activation's workspaceRealpath is a
// verbatim copy of the project's workspacePath), so pilotHandoff — which
// re-derives the digest from the LIVE snapshot on every boot — sees a
// different activationsDigest and refuses "Owner pilot route is not formally
// closed as recorded" (src/managed-claude-routing.mjs) unless the driver's
// routing bridge re-points BOTH digests (commit 2be54ff). This file drives the
// REAL startManagedClaudeRouting with synthetic data only (temp-dir
// workspaces, no production state read, no production path anywhere):
//   - stale direction: the rewritten state with the handoff + persistent
//     handover still carrying the PRE-rewrite (production-shaped) digest
//     refuses with that exact message, BEFORE any ledger I/O (no file at the
//     ledger path afterwards);
//   - redirected direction: the same state with both digests recomputed over
//     the rewritten activations composes the full route (a handle returns)
//     and closes cleanly — the digest gate is the only difference.
// src/ is imported, never modified. The composition is fixture-mode (no
// credentials, no launch): nothing but the loopback context service runs and
// the handle closes before the case ends.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";

test("the route's activationsDigest gate re-derives from the live snapshot (stale refuses before any ledger I/O; redirected composes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cingcing-e1-"));
  // The two workspace locations: the synthetic project path, and the location
  // the isolation rewrite would re-point it to (workspaceRealpath rides the
  // activations verbatim — the exact surface class 2be54ff closed).
  const wsOrig = mkdtempSync(join(dir, "ws-orig-"));
  const wsNew = mkdtempSync(join(dir, "ws-new-"));
  const ledger = join(dir, "managed-claude.sqlite");
  // The anchor project's pilot, formally closed, and the trusted decision in
  // effect — the shape test/claude-routing-entry.test.mjs seeds, with the
  // project workspace swapped for a real temp dir.
  const anchor = {
    approvalId: "independent_login_renewal",
    projectId: "p",
    chatId: "oc_dm",
    appId: "cli_fixture",
    ownerId: "ou_owner",
    bindingRevision: 0,
    ledgerFileId: "a".repeat(64),
  };
  const activation = (workspaceRealpath) => ({
    activationId: "op_1",
    approvalId: "independent_login_renewal",
    approvalRevision: 1,
    scope: { projectId: "p", channelId: "oc_dm", agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: "ou_owner",
    endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "enr_1",
    sources: [{
      sourceKey: "om_decision_1",
      eventId: "evt_1",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dsp_1",
    }],
  });
  const dAnchor = handoverDigest(anchor);
  const dActOrig = handoverDigest([activation(wsOrig)]);
  const dActNew = handoverDigest([activation(wsNew)]);
  assert.notEqual(dActOrig, dActNew, "the rewrite must change the activations digest");
  const profile = {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable: process.execPath,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract: "c",
    endpoint: "http://127.0.0.1:9",
  };
  const binding = (handoff) => ({
    projectId: "p",
    ownerId: "ou_owner",
    appId: "cli_fixture",
    chatId: "oc_dm",
    handoff,
  });
  // The rewritten state (workspace + workspaceRealpath re-pointed) as the
  // isolation layer produces it, with the persistent handover record.
  const state = (activationsDigest) => ({
    projects: [{ id: "p", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: wsNew }],
    ownerPilotLedger: anchor,
    managedRuntimeRoutes: { version: 1, activations: [activation(wsNew)] },
    ownerPilotClaudeHandover: {
      version: 1,
      projectId: "p",
      handovers: [{ decidedAt: 1, notBefore: 1, anchorDigest: dAnchor, activationsDigest }],
    },
  });
  // Core's live snapshot: the persistent handover digest is the only field
  // the two directions differ in (the driver bridge re-points it with the
  // baked handoff).
  let liveDigest = dActOrig;
  const listeners = new Set();
  const core = {
    snapshot: () => state(liveDigest),
    transact: async (fn) => {
      const r = fn(state);
      for (const l of listeners) l();
      return r === undefined ? { committed: true } : r;
    },
    subscribeCommitted: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  // A mutation that disables the digest gate would make the stale call
  // COMPOSE: whatever resolves is closed before the assertion fails, so the
  // one-time-copy red control cannot hang the runner.
  const stray = [];
  try {
    // Stale direction: the baked handoff still names the production digest —
    // the exact refusal 2be54ff fixed, and nothing at the ledger path (the
    // refusal precedes every ledger I/O).
    await assert.rejects(
      startManagedClaudeRouting({
        file: ledger,
        core,
        projects: [binding({ version: 1, anchorDigest: dAnchor, activationsDigest: dActOrig })],
        profile,
      }).then((composed) => {
        stray.push(composed);
        return composed;
      }),
      /Owner pilot route is not formally closed as recorded/,
    );
    assert.equal(existsSync(ledger), false, "the route refusal must precede all ledger I/O");
    // Redirected direction: both digests re-pointed over the rewritten
    // activations (the driver bridge's re-point) — the route composes.
    liveDigest = dActNew;
    const handle = await startManagedClaudeRouting({
      file: ledger,
      core,
      projects: [binding({ version: 1, anchorDigest: dAnchor, activationsDigest: dActNew })],
      profile,
    });
    assert.equal(typeof handle.close, "function");
    assert.equal(typeof handle.status, "function");
    await handle.close();
    assert.ok(existsSync(ledger), "the composed route created the ledger Core fixed");
  } finally {
    for (const handle of stray.splice(0)) {
      try {
        await handle.close();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
