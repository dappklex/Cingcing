// Synthetic scheduling witness, installed only in this test's actual fork.
// The real owned ledger and SQLite transaction still create the outbox.
import { ConversationStore } from "../../src/conversation-store.mjs";

const ownedSessions = ConversationStore.prototype.ownedSessions;
const post = process.send?.bind(process);
ConversationStore.prototype.ownedSessions = function (identity) {
  const ledger = Reflect.apply(ownedSessions, this, [identity]);
  const complete = ledger.completeTurn.bind(ledger);
  ledger.completeTurn = (scope, proof, input) => {
    const result = complete(scope, proof, input);
    if (result.outbox && !result.duplicate)
      post?.(
        {
          syntheticOutbox: {
            id: result.outbox.id,
            text: result.outbox.result.text,
          },
        },
        () => {},
      );
    return result;
  };
  return ledger;
};
