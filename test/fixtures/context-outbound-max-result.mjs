// The fake provider caps its own answer at 128 KiB. Exercise the wire's
// larger canonical bound at the actual worker's SQLite completion boundary.
import { ConversationStore } from "../../src/conversation-store.mjs";

const ownedSessions = ConversationStore.prototype.ownedSessions;
ConversationStore.prototype.ownedSessions = function (identity) {
  const ledger = Reflect.apply(ownedSessions, this, [identity]);
  const complete = ledger.completeTurn.bind(ledger);
  ledger.completeTurn = (scope, proof, input) =>
    complete(scope, proof, {
      ...input,
      result: { text: "\x01".repeat(200000) },
    });
  return ledger;
};
