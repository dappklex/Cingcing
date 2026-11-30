// Mutate only a private online backup of the completed two-round fixture.
import assert from "node:assert/strict";
import { backup, DatabaseSync } from "node:sqlite";
import { ConversationStore } from "../../src/conversation-store.mjs";
import {
  independentLoginRenewal,
  ownerPilotApprovalId,
  ownerSuccessorApprovalId,
} from "../../src/managed-owner-pilot-contract.mjs";

export async function assertSharedSuccessorBudget(source, copy, {
  currentApproval = ownerSuccessorApprovalId,
  previousApproval = ownerPilotApprovalId,
  accountWitness,
} = {}) {
  await backup(source, copy);
  const store = new ConversationStore(copy);
  const db = new DatabaseSync(copy);
  try {
    const lookup = db.prepare(
      "SELECT * FROM managed_enrollments WHERE approval=?",
    );
    const original = lookup.get(ownerPilotApprovalId),
      successor = lookup.get(currentApproval),
      historical = lookup.get(previousApproval);
    const admin = store.managedExecutorState({ runtimeOwner: successor.owner });
    const currentLaunch = db
      .prepare("SELECT id FROM managed_launches WHERE enrollment=?")
      .get(successor.id);
    const oldLaunch = db
      .prepare("SELECT id FROM managed_launches WHERE enrollment=?")
      .get(original.id);
    // The independent renewal already has both allowed intents in this
    // snapshot. The legacy fixture instead models one charge held elsewhere.
    if (currentApproval === independentLoginRenewal) {
      const attempt = {enrollmentId:successor.id, launchId:currentLaunch.id};
      assert.throws(() => admin.reserveRestrictedLogin(attempt, {...accountWitness, workspaceId:"mismatch"}),
        {code:"activation_unconfirmed"});
      assert.throws(() => admin.reserveRestrictedLogin(attempt, accountWitness), {code:"login_budget"});
    } else {
      // Charge the one intent to the other enrollment; the successor has no
      // local intent in this counterexample and its app-server is still live.
      db.prepare(
        "UPDATE managed_restricted_logins SET enrollment=?,launch=? WHERE enrollment=?",
      ).run(original.id, oldLaunch.id, successor.id);
      assert.throws(
        () =>
          admin.reserveRestrictedLogin({
            enrollmentId: successor.id,
            launchId: currentLaunch.id,
          }),
        { code: "login_budget" },
      );
      db.prepare(
        "UPDATE managed_restricted_logins SET enrollment=?,launch=? WHERE enrollment=?",
      ).run(successor.id, currentLaunch.id, original.id);
    }

    const lookupSource = db.prepare(
      "SELECT * FROM managed_dispatches WHERE enrollment=? ORDER BY rowid",
    );
    const predecessor = lookupSource.get(historical.id),
      [, second] = lookupSource.all(successor.id);
    const scope = db
      .prepare(
        "SELECT project AS projectId,channel AS channelId,agent AS agentId FROM conversations WHERE id=?",
      )
      .get(successor.conversation);
    const session = db
      .prepare("SELECT * FROM owned_sessions WHERE id=?")
      .get(second.session);
    const ledger = store.ownedSessions({ runtimeOwner: session.runtime_owner });
    const secondTurn = db
      .prepare("SELECT id FROM managed_turns WHERE task=?")
      .get(second.task);
    // One known successor submission and one unresolved predecessor submission.
    // Both writer checks must serialize on the shared physical database.
    db.prepare(
      "UPDATE managed_turns SET status='prepared', submission_id=NULL WHERE id=?",
    ).run(secondTurn.id);
    const rootSession = {
      ...session,
      id: "historical-session",
      conversation: historical.conversation,
      provider_session: "historical-thread",
      creation_receipt: "historical-creation",
    };
    const columns = Object.keys(rootSession);
    db.prepare(
      "INSERT INTO owned_sessions(" +
        columns.join(",") +
        ") VALUES(" +
        columns.map(() => "?").join(",") +
        ")",
    ).run(...columns.map((k) => rootSession[k]));
    const oldTurn = {
      ...db
        .prepare("SELECT * FROM managed_turns WHERE id=?")
        .get(secondTurn.id),
      id: "unknown-turn",
      session: rootSession.id,
      conversation: historical.conversation,
      task: predecessor.task,
      message: predecessor.message,
      writer_held: 0,
      status: "uncertain",
      submission_id: "unknown-submission",
      provider_turn: null,
      accept_receipt: null,
      terminal_receipt: null,
    };
    const fields = Object.keys(oldTurn);
    db.prepare(
      "INSERT INTO managed_turns(" +
        fields.join(",") +
        ") VALUES(" +
        fields.map(() => "?").join(",") +
        ")",
    ).run(...fields.map((k) => oldTurn[k]));
    assert.throws(
      () =>
        ledger.markSubmitting(
          { ...scope },
          {
            sessionId: session.id,
            generation: session.generation,
            ownershipEpoch: session.ownership_epoch,
          },
          { turnId: secondTurn.id, submissionId: "refused-third" },
        ),
      { code: "dispatch_budget" },
    );
    assert.equal(
      db
        .prepare("SELECT submission_id FROM managed_turns WHERE id=?")
        .get(secondTurn.id).submission_id,
      null,
    );
  } finally {
    db.close();
    store.close();
  }
}
