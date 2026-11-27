// The owner-pilot → Claude handover closed loop through the real atomic
// plugin's handlers, on a temporary Core file: a pilot route the retained
// history shows formally settled → the trusted decision appends the persistent
// record → every old pilot entry refuses with one code, across a restart → an
// operator the site does not vouch for writes nothing → the trusted withdrawal
// appends and the old entries are refused no longer. No Claude route, model,
// CLI, Feishu or host is reached; the handlers and helpers are the normal
// Main's.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAtomicPlugin } from "../src/main.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

// The immutable pilot anchor of the fixture project, exactly as Core retains it.
const anchor = Object.freeze({
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "FAKE-APP",
  ownerId: "FAKE-OWNER",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
// The activation a formally closed pilot leaves in Core: blocked/closed, its
// source admitted with its dispatch ({...route, state: "blocked", code: "closed"}).
const settled = (workspace) => ({
  activationId: "op_1",
  approvalId: ownerPilotApprovalId,
  approvalRevision: 1,
  scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  actorId: "FAKE-OWNER",
  endpoint: {
    endpointId: "FAKE-APP",
    appId: "FAKE-APP",
    brand: "feishu",
    ownerId: "FAKE-OWNER",
  },
  targetId: "owner",
  bindingRevision: 0,
  workspaceRealpath: workspace,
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
});
const oldEntries = [
  "start-owner-pilot",
  "prepare-owner-pilot-successor",
  "prepare-independent-owner-pilot",
];

async function harness(t) {
  const f = await fixture(t);
  await f.seed();
  // The retained pilot history and the anchor, as a previous composition left
  // them on disk; Core validates them when the plugin loads the file.
  const file = join(f.domain.actualRoot, "state.json");
  const history = settled(join(f.base, "workspace"));
  await writeFile(
    file,
    JSON.stringify({
      ...JSON.parse(await readFile(file, "utf8")),
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: { version: 1, activations: [history] },
    }),
    { mode: 0o600 },
  );
  const activate = async () => {
    // The site check answers only while the composition is current; the
    // test flips it once the plugin is up.
    const site = { current: true };
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {
          if (!site.current)
            throw Object.assign(new Error("Owner pilot site is not current"), {
              code: "OWNER_PILOT_SITE_STALE",
            });
        },
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
      },
      {
        native: null,
        orca: {
          async workspaces() {
            return [];
          },
          async send() {
            return { status: "input_accepted" };
          },
        },
      },
    );
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    const call = (name, input = { projectId: "p" }) => f.handlers.get(name)(input);
    const a = {
      instance,
      site,
      snapshot: () => call("snapshot"),
      decide: (input) => call("decide-owner-pilot-claude-handover", input),
      withdraw: (input) => call("withdraw-owner-pilot-claude-handover", input),
      oldEntries: () => oldEntries.map((name) => [name, () => call(name)]),
      async close() {
        await plugin.close();
        f.handle = null;
      },
    };
    return a;
  };
  return {
    file,
    history,
    activate,
    persisted: async () =>
      JSON.parse(await readFile(file, "utf8")).ownerPilotClaudeHandover,
  };
}

test("a settled pilot: the trusted decision persists the handover, every old pilot entry refuses with one code across a restart, and the trusted withdrawal ends the refusal without rewriting the decision", { timeout: 180000 }, async (t) => {
  const h = await harness(t);
  let a = await h.activate();
  let entry;
  try {
    // Before the decision there is no record, and a pilot start is available.
    assert.equal(await h.persisted(), undefined);
    let snapshot = await a.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    // The trusted decision: one entry carrying the live anchor and history
    // digests, persisted as Core keeps it.
    const before = Date.now();
    entry = await a.decide();
    assert.ok(entry.decidedAt >= before && entry.decidedAt <= Date.now());
    assert.deepEqual(entry, {
      decidedAt: entry.decidedAt,
      notBefore: entry.decidedAt,
      anchorDigest: handoverDigest(anchor),
      activationsDigest: handoverDigest([h.history]),
    });
    assert.deepEqual(await h.persisted(), {
      version: 1,
      projectId: "p",
      handovers: [entry],
    });
    snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeHandover, {
      projectId: "p",
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
    });
    assert.equal(snapshot.ownerPilotStartAvailable, false);
    // Every old pilot entry refuses identically, before any service state.
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "owner_pilot_handed_over", projectId: "p" }, name);
    // A second decision while in effect changes nothing, and so does a
    // decision for a project that is not the anchor.
    await assert.rejects(a.decide(), { code: "owner_pilot_handover_in_effect" });
    await assert.rejects(a.decide({ projectId: "q" }), {
      code: "owner_pilot_handover_project_mismatch",
    });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [entry] });
    // Nothing was started: the activation history is exactly the retained one.
    assert.deepEqual(a.instance.store.snapshot().managedRuntimeRoutes.activations, [h.history]);
  } finally {
    await a.close();
  }
  // Restart: the persistent record alone refuses, before any live route.
  a = await h.activate();
  try {
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "owner_pilot_handed_over", projectId: "p" }, name);
    // The trusted withdrawal drains the route (none composed here), appends
    // the withdrawal to the same entry, and the start is available again.
    const withdrawn = await a.withdraw();
    assert.equal(withdrawn.withdrawnAt >= entry.decidedAt, true);
    const { withdrawnAt, ...decision } = withdrawn;
    assert.deepEqual(decision, entry);
    assert.deepEqual(await h.persisted(), {
      version: 1,
      projectId: "p",
      handovers: [withdrawn],
    });
    const snapshot = await a.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    // The old entries are refused no longer by the handover: without a
    // context service they fail for that reason, identically.
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "atomic_managed_unavailable" }, name);
    // A withdrawal with nothing in effect is refused and writes nothing.
    await assert.rejects(a.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [withdrawn] });
    // A new decision after the withdrawal is a second entry; the first keeps
    // its withdrawal.
    const again = await a.decide();
    assert.ok(again.decidedAt >= withdrawn.withdrawnAt);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    assert.deepEqual(await h.persisted(), {
      version: 1,
      projectId: "p",
      handovers: [withdrawn, again],
    });
  } finally {
    await a.close();
  }
});

test("an operator the site does not vouch for can neither decide nor withdraw: nothing is written and the pilot entries are untouched", { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const a = await h.activate();
  try {
    a.site.current = false;
    await assert.rejects(a.decide(), { code: "OWNER_PILOT_SITE_STALE" });
    await assert.rejects(a.withdraw(), { code: "OWNER_PILOT_SITE_STALE" });
    assert.equal(await h.persisted(), undefined);
    a.site.current = true;
    // A malformed decision is refused before anything is written.
    await assert.rejects(a.decide({ projectId: "p", extra: true }), {
      code: "atomic_managed_unavailable",
    });
    assert.equal(await h.persisted(), undefined);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, true);
    // With the record in effect, a stale site still blocks the withdrawal.
    const entry = await a.decide();
    a.site.current = false;
    await assert.rejects(a.withdraw(), { code: "OWNER_PILOT_SITE_STALE" });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [entry] });
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
  } finally {
    await a.close();
  }
});

// Concurrent clicks cross in the store's write queue: each write re-checks its
// own draft, so the loser leaves the draft untouched and is refused as an
// ordinary conflict. Nothing becomes a failed write.
const outcome = (promise) => promise.then(() => "ok", (error) => error.code ?? error.message);

test("concurrent clicks: a double decision appends once and a crossed withdrawal withdraws once, the others refused as ordinary conflicts, and the plugin keeps writing", { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const a = await h.activate();
  try {
    const decisions = await Promise.all([a.decide(), a.decide(), a.decide()].map(outcome));
    const decided = decisions.filter((r) => r === "ok").length;
    assert.equal(decided, 1);
    assert.deepEqual(
      decisions.filter((r) => r !== "ok"),
      ["owner_pilot_handover_in_effect", "owner_pilot_handover_in_effect"],
    );
    const record = await h.persisted();
    assert.equal(record.handovers.length, 1);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    // Two withdrawals and a decision at once: one withdrawal commits; the
    // other withdrawal and the decision are ordinary refusals.
    const crossed = await Promise.all([a.withdraw(), a.withdraw(), a.decide()].map(outcome));
    assert.deepEqual(
      [...crossed].sort(),
      ["ok", "owner_pilot_handover_in_effect", "owner_pilot_handover_not_in_effect"],
    );
    const withdrawn = await h.persisted();
    assert.equal(withdrawn.handovers.length, 1);
    assert.ok(withdrawn.handovers[0].withdrawnAt >= record.handovers[0].decidedAt);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, true);
    // The write gate is intact: the next decision commits as a second entry.
    assert.equal(await outcome(a.decide()), "ok");
    assert.equal((await h.persisted()).handovers.length, 2);
  } finally {
    await a.close();
  }
});
