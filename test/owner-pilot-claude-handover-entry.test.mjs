// The owner-pilot → Claude handover closed loop through the real atomic
// plugin's handlers, on a temporary Core file: a pilot route the retained
// history shows formally settled → the trusted decision appends the persistent
// record → every old pilot entry refuses with one code, across a restart → a
// withdrawal with no ledger to confirm a drain from refuses and changes
// nothing → once the site composes again, the trusted withdrawal appends and
// the old entries are refused no longer → an operator the site does not vouch
// for writes nothing. The candidate carries the proposal as the publisher
// composes it, with an executable that is absent: the decision's route stays
// suspended (the record alone is the exclusion), so no model, CLI, Feishu or
// host is reached; the handlers and helpers are the normal Main's.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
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
const outcome = (promise) => promise.then(() => "ok", (error) => error.code ?? error.message);
const claudeLedgerPath = (f) => join(f.domain.actualRoot, "managed-claude.sqlite");
// The launch states the Claude ledger records, in id order (read-only, a
// fresh connection each time: the route holds its own).
const launchStates = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT state FROM managed_launches ORDER BY id").all().map((r) => r.state);
  } finally {
    db.close();
  }
};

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
  const activate = async ({ executable = join(f.base, "absent-claude") } = {}) => {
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
        // The proposal the candidate carries, as the publisher composes it
        // from the site's staging: the sealed handoff and a profile whose
        // executable is absent on this machine (a restart may name one that
        // exists: nothing is launched without a source).
        managedClaudeRouting: {
          projects: [
            {
              projectId: "p",
              ownerId: "FAKE-OWNER",
              appId: "FAKE-APP",
              chatId: "oc_dm",
              handoff: {
                version: 1,
                anchorDigest: handoverDigest(anchor),
                activationsDigest: handoverDigest([history]),
              },
            },
          ],
          profile: {
            id: "claude-fixture",
            provider: "claude",
            mode: "fixture",
            executable,
            model: "m",
            contractVersion: "claude-dm-v1",
            contract: "c",
            endpoint: "http://127.0.0.1:9",
          },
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
    claudeLedger: claudeLedgerPath(f),
    persisted: async () =>
      JSON.parse(await readFile(file, "utf8")).ownerPilotClaudeHandover,
  };
}

test("a settled pilot: the trusted decision persists the handover, every old pilot entry refuses with one code across a restart, a withdrawal without a readable ledger refuses (an absent path is no evidence of a drain) and keeps the record and its fence, and once the site composes again the trusted withdrawal ends the refusal without rewriting the decision", { timeout: 180000 }, async (t) => {
  const h = await harness(t);
  let a = await h.activate();
  let entry, persisted;
  try {
    // Before the decision there is no record, and a pilot start is available.
    assert.equal(await h.persisted(), undefined);
    let snapshot = await a.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    // The trusted decision: one entry carrying the live anchor and history
    // digests, persisted as Core keeps it, returned beside the outcome of the
    // route it composed in the same instance — the executable is absent, so
    // the route stays suspended and the target fenced.
    const before = Date.now();
    entry = await a.decide();
    assert.ok(entry.decidedAt >= before && entry.decidedAt <= Date.now());
    const { routing, ...decision } = entry;
    persisted = decision;
    assert.deepEqual(routing, {
      status: "suspended",
      code: "managed_claude_unavailable",
    });
    assert.deepEqual(persisted, {
      decidedAt: entry.decidedAt,
      notBefore: entry.decidedAt,
      anchorDigest: handoverDigest(anchor),
      activationsDigest: handoverDigest([h.history]),
    });
    assert.deepEqual(await h.persisted(), {
      version: 1,
      projectId: "p",
      handovers: [persisted],
    });
    snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeHandover, {
      projectId: "p",
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
    });
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: true,
    });
    assert.equal(snapshot.ownerPilotStartAvailable, false);
    // Every old pilot entry refuses identically, before any service state.
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "owner_pilot_handed_over", projectId: "p" }, name);
    // A second decision while in effect resumes the same entry: it composes
    // again, appends nothing and changes nothing. A decision for a project
    // that is not the anchor is refused.
    assert.deepEqual(await a.decide(), entry);
    await assert.rejects(a.decide({ projectId: "q" }), {
      code: "owner_pilot_handover_project_mismatch",
    });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [persisted] });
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
    // No Claude ledger was ever written on this site (the composition failed
    // before any open). The withdrawal has nothing it can confirm a drain
    // from — path existence is not evidence either way — and refuses before
    // the record: the decision and its fence stay, the boundary is released,
    // and the old entries still refuse by the handover.
    assert.equal(existsSync(h.claudeLedger), false);
    await assert.rejects(a.withdraw(), { code: "claude_handover_drain_unconfirmed" });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [persisted] });
    const fenced = await a.snapshot();
    assert.equal(fenced.ownerPilotStartAvailable, false);
    assert.deepEqual(fenced.ownerPilotClaudeHandover, {
      projectId: "p",
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
    });
    assert.deepEqual(fenced.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: true,
    });
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "owner_pilot_handed_over", projectId: "p" }, name);
    // The plugin keeps writing: a crossing decision is still the one refused
    // as busy after the refused withdrawal released the boundary.
    assert.equal(await outcome(a.decide()), "ok");
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [persisted] });
  } finally {
    await a.close();
  }
  // The cause repaired: the site now carries an executable that exists, so
  // the activation composes the route for the record in effect (no second
  // decision, nothing launched without a source). The trusted withdrawal
  // drains through that composed route, appends the withdrawal to the same
  // entry, and the start is available again.
  a = await h.activate({ executable: process.execPath });
  try {
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    const withdrawn = await a.withdraw();
    assert.equal(withdrawn.withdrawnAt >= entry.decidedAt, true);
    const { withdrawnAt, ...decision } = withdrawn;
    assert.deepEqual(decision, persisted);
    assert.deepEqual(await h.persisted(), {
      version: 1,
      projectId: "p",
      handovers: [withdrawn],
    });
    const snapshot = await a.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    // The composed route stays attached with the project's binding retired:
    // the site still carries the proposal, so the panel shows the route
    // composed, no longer in service of a handover.
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "composed",
    });
    // The old entries are refused no longer by the handover: without a
    // context service they fail for that reason, identically.
    for (const [name, call] of a.oldEntries())
      await assert.rejects(call(), { code: "atomic_managed_unavailable" }, name);
    // A withdrawal with nothing in effect is refused and writes nothing.
    await assert.rejects(a.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [withdrawn] });
    // A new decision after the withdrawal is a second entry; the first keeps
    // its withdrawal. The executable exists now, so the route composes.
    const { routing: againRouting, ...again } = await a.decide();
    assert.ok(again.decidedAt >= withdrawn.withdrawnAt);
    assert.deepEqual(againRouting, { status: "composed" });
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
    const { routing, ...entry } = await a.decide();
    assert.equal(routing.status, "suspended");
    a.site.current = false;
    await assert.rejects(a.withdraw(), { code: "OWNER_PILOT_SITE_STALE" });
    assert.deepEqual(await h.persisted(), { version: 1, projectId: "p", handovers: [entry] });
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
  } finally {
    await a.close();
  }
});

// Concurrent clicks: the per-project boundary refuses the second holder before
// anything is held or written, so a double decision appends once and a
// withdrawal never crosses a decision of the same project. Each write still
// re-checks its own draft in the store's write queue. Nothing becomes a failed
// write.

test("concurrent clicks: a double decision appends once, a withdrawal and a decision of the same project never cross (refused as unconfirmed while there is no ledger to confirm a drain from, committing once the site composes), the others refused as busy, and the plugin keeps writing", { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  // Phase A — the executable absent: the decision's route is suspended and no
  // Claude ledger exists, so a withdrawal has nothing to confirm a drain from.
  let a = await h.activate();
  try {
    const decisions = await Promise.all([a.decide(), a.decide(), a.decide()].map(outcome));
    assert.equal(decisions.filter((r) => r === "ok").length, 1);
    assert.deepEqual(
      decisions.filter((r) => r !== "ok"),
      ["claude_handover_busy", "claude_handover_busy"],
    );
    const record = await h.persisted();
    assert.equal(record.handovers.length, 1);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(existsSync(h.claudeLedger), false);
    // A withdrawal crossed with a resumption of the decision: the withdrawal
    // cannot confirm its drain and refuses synchronously — it held nothing
    // the crossing decision could meet — so the resumption is admitted and
    // composes nothing; the record stays exactly as the first decision wrote
    // it. (The crossing that does meet the boundary is phase B's.)
    assert.deepEqual(await Promise.all([a.withdraw(), a.decide()].map(outcome)), [
      "claude_handover_drain_unconfirmed",
      "ok",
    ]);
    assert.deepEqual(await h.persisted(), record);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(existsSync(h.claudeLedger), false);
  } finally {
    await a.close();
  }
  // Phase B — the cause repaired: the record-in-effect activation composes,
  // opens the Claude ledger and launches nothing (no source ever arrives);
  // the withdrawals below drain through that composed route.
  a = await h.activate({ executable: process.execPath });
  try {
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(existsSync(h.claudeLedger), true);
    assert.deepEqual(launchStates(h.claudeLedger), []);
    const record = await h.persisted();
    // The withdrawal holds the boundary while its composed route drains; a
    // resumption of a decision whose route is already composed returns before
    // the boundary (it has nothing to compose), so the two do not meet and
    // the withdrawal commits alone. The boundary a crossing click does meet
    // is the double withdrawal's below, and the new decision's after it.
    assert.deepEqual(await Promise.all([a.withdraw(), a.decide()].map(outcome)), ["ok", "ok"]);
    const withdrawn = await h.persisted();
    assert.equal(withdrawn.handovers.length, 1);
    assert.deepEqual(withdrawn.handovers[0].decidedAt, record.handovers[0].decidedAt);
    assert.ok(withdrawn.handovers[0].withdrawnAt >= record.handovers[0].decidedAt);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, true);
    // A new decision commits as a second entry. Crossed with a withdrawal, the
    // resumption of a composed decision returns before the boundary (nothing
    // to compose), so the withdrawal meets no holder and commits the second
    // entry too; the holder a second withdrawal does meet is the first one's
    // (below).
    assert.equal(await outcome(a.decide()), "ok");
    assert.deepEqual(await Promise.all([a.decide(), a.withdraw()].map(outcome)), ["ok", "ok"]);
    const second = await h.persisted();
    assert.equal(second.handovers.length, 2);
    assert.deepEqual(second.handovers[0], withdrawn.handovers[0]);
    assert.ok(second.handovers[1].withdrawnAt >= second.handovers[1].decidedAt);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, true);
    // A new decision commits as a third entry. A double withdrawal of it
    // commits once — the boundary is held while the composed route drains, and
    // the second click is refused as busy — and with nothing in effect, a
    // withdrawal is an ordinary refusal that writes nothing.
    assert.equal(await outcome(a.decide()), "ok");
    assert.deepEqual(await Promise.all([a.withdraw(), a.withdraw()].map(outcome)), [
      "ok",
      "claude_handover_busy",
    ]);
    await assert.rejects(a.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
    const twice = await h.persisted();
    assert.equal(twice.handovers.length, 3);
    assert.ok(twice.handovers[2].withdrawnAt >= twice.handovers[2].decidedAt);
    assert.deepEqual(twice.handovers.slice(0, 2), second.handovers);
    // The write gate is intact: the next decision commits as a fourth entry.
    assert.equal(await outcome(a.decide()), "ok");
    assert.equal((await h.persisted()).handovers.length, 4);
    // Nothing was launched throughout: the ledger's launches are empty.
    assert.deepEqual(launchStates(h.claudeLedger), []);
  } finally {
    await a.close();
  }
});
