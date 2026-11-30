// The retired tail's settlement site pin, derived read-only at prepare from
// the original binding: the anchor ledger's own owner and chat, the exact
// tail activation Core still carries, the anchor's physical ledger identity,
// and the one Core message id verified on site with its original Feishu
// message id. The verified id is an explicit staged input — prepare never
// scans messages by their words or recency, so an old same-text copy is no
// more selectable here than at the close. Everything is re-verified whole
// before the pin exists, and nothing here writes.
import {
  ownerSettlementAuthorization,
  retiredOwnerTailRoute,
} from "../../src/managed-owner-pilot-contract.mjs";
import { pilotLedgerFileId } from "./pilot-settlement.mjs";
import { need } from "./owner-pilot-site.mjs";

export function ownerPilotSettlementSite({
  state,
  projectId,
  ledgerFile,
  messageId,
}) {
  need(
    typeof messageId === "string" && messageId.length > 0,
    "Name the Core message id verified on site",
  );
  const ledger = state.ownerPilotLedger;
  need(
    ledger && ledger.projectId === projectId,
    "Retired tail anchor is not the pilot project",
  );
  // The authorization is the one verified message, whole on the original
  // binding: exact settlement words, inbound and received, p2p, from the
  // anchor ledger's own owner on its own chat.
  const authorization = ownerSettlementAuthorization(state, projectId, messageId);
  need(
    authorization?.source?.messageId,
    "Settlement authorization is not whole on the original binding",
  );
  // The exact tail activation: the enabled login-renewal route of the
  // complete chain. Exists only before settlement — a pin cannot be derived
  // from a closed tail, so prepare and the close can never wait on each
  // other.
  const route = retiredOwnerTailRoute(
    state,
    state.ownerIndependentLoginRenewal?.operationId,
  );
  need(route, "The retired tail is not the enabled renewal tail");
  // The anchor's physical ledger is still the retained one.
  need(
    pilotLedgerFileId(ledgerFile) === ledger.ledgerFileId,
    "Original physical ledger changed",
  );
  return Object.freeze({
    projectId,
    activationId: route.activationId,
    ledgerFileId: ledger.ledgerFileId,
    ownerId: ledger.ownerId,
    chatId: ledger.chatId,
    messageId,
    feishuMessageId: authorization.source.messageId,
  });
}
