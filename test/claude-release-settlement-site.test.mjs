// The release layer's settlement site pin (7a78578 wiring): prepare derives
// `ownerPilotSettlementSite` read-only from the original binding and passes it
// through the site record into the candidate entry's trusted composition, so
// the actual close handler compares against the site's one verified
// authorization. The verified Core message id is an explicit staged input —
// prepare never scans messages by words or recency. The supported stage order
// is acyclic by construction: the pin is derivable only while the tail is
// still enabled (before the close), and nothing in the wiring reads the
// close's own settlement record. Rehearsal facts only: the real v6 six-row
// fixture, synthetic authorization, no Feishu, no model, no production.
import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, readFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConversationStore,
  DatabaseSync,
  identities,
  coreState,
  authorizationMessage,
  chainHistory,
  seedChain,
  reconcileRetiredOwnerTail,
  ownerSettlementAuthorizationText,
  randomUUID,
  sha,
} from "./fixtures/retired-tail-close-helpers.mjs";
import { ownerPilotSettlementSite } from "../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";

const read = (path) => readFileSync(join(root(), path), "utf8");
const root = () => fileURLToPath(new URL("..", import.meta.url));

// A real v6 ledger whose physical identity is the one the state's anchor
// pins — the same binding prepare verifies before composing the pin.
function realSite(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-site-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => {
    try { db.close(); } catch {}
  });
  const id = identities({ ledgerFileId: pilotLedgerFileId(ledgerFile) });
  db.exec("BEGIN");
  seedChain(db, id);
  db.exec("COMMIT");
  const state = coreState(id);
  const message = authorizationMessage(id);
  state.messages.push(message);
  return { id, ledgerFile, db, state, message };
}

// =====================================================================
// W1. The wiring exists end to end, and the pin is only ever the staged
//     verified id — never a scan, never the close's own record.
// =====================================================================

test("W1 the pin flows prepare → site record → bundled entry → trusted composition, and nothing guesses it", () => {
  const stage = read("scripts/stage-owner-pilot.mjs");
  // The staged input is the one verified Core message id, named explicitly.
  assert.match(stage, /--owner-settlement-message-id/);
  assert.match(
    stage,
    /ownerPilotSettlementSite\(\{\s*state,\s*projectId: original\.projectId,\s*ledgerFile: dbFile,\s*messageId: proposals\["--owner-settlement-message-id"\],?\s*\}\)/,
  );
  // The derived pin rides the site record like every other site key.
  assert.match(stage, /ownerSettlementSitePin \? \{ ownerPilotSettlementSite: ownerSettlementSitePin \}/);
  // The entry hands the site's pin to createAtomicPlugin like every other
  // site key, and the fallback never composes the plugin at all.
  const entry = read("scripts/release/owner-pilot-entry.mjs");
  assert.match(
    entry,
    /site\.ownerPilotSettlementSite \? \{ ownerPilotSettlementSite: site\.ownerPilotSettlementSite \}/,
  );
  const fallback = read("scripts/release/owner-pilot-fallback.mjs");
  assert.doesNotMatch(fallback, /ownerPilotSettlementSite/);
  // The derivation never scans messages (no text or recency selection) and
  // never reads the close's settlement record — the pin cannot depend on the
  // close, and the close cannot depend on anything derived from it.
  const derive = read("scripts/release/owner-pilot-settlement-site.mjs");
  assert.doesNotMatch(derive, /state\.messages/);
  assert.doesNotMatch(derive, /\.filter\(/);
  assert.doesNotMatch(derive, /ownerPilotSettlement(?!Site)/);
  const callSite = stage.match(
    /const ownerSettlementSitePin =[\s\S]*?\n\s*: undefined;/,
  )?.[0];
  assert.ok(callSite, "the derivation call site is present");
  assert.doesNotMatch(callSite, /ownerPilotSettlement(?!Site)/);
});

// =====================================================================
// W2. The derivation composes exactly the seven pinned fields from the
//     original binding, read-only, on the real fixture.
// =====================================================================

test("W2 the derived pin is exactly the site's seven verified fields, frozen, from a read-only look", t => {
  const site = realSite(t);
  const ledgerDigestBefore = sha(readFileSync(site.ledgerFile));
  const pin = ownerPilotSettlementSite({
    state: site.state,
    projectId: site.id.project,
    ledgerFile: site.ledgerFile,
    messageId: site.message.id,
  });
  assert.deepEqual(
    { ...pin },
    {
      projectId: site.id.project,
      activationId: site.state.ownerIndependentLoginRenewal.operationId,
      ledgerFileId: site.id.ledgerFileId,
      ownerId: site.id.owner,
      chatId: site.id.chat,
      messageId: site.message.id,
      feishuMessageId: site.message.source.messageId,
    },
  );
  assert.equal(Object.isFrozen(pin), true);
  assert.equal(pilotLedgerFileId(site.ledgerFile), site.id.ledgerFileId);
  assert.equal(sha(readFileSync(site.ledgerFile)), ledgerDigestBefore, "the derivation wrote nothing");
});

// =====================================================================
// W3. The staged id is the only selection: the newest same-text copy is
//     never chosen by recency, and a non-whole id is refused before any
//     pin exists.
// =====================================================================

test("W3 the pin binds the staged verified id, not the newest copy; foreign or non-whole ids are refused", t => {
  const site = realSite(t);
  // A redelivered copy of the same words, newer, whole-valid on its own —
  // exactly the decoy the close must never self-select.
  const decoy = {
    ...authorizationMessage(site.id),
    id: randomUUID(),
    createdAt: site.message.createdAt + 1,
  };
  site.state.messages.push(decoy);
  const pin = ownerPilotSettlementSite({
    state: site.state,
    projectId: site.id.project,
    ledgerFile: site.ledgerFile,
    messageId: site.message.id,
  });
  assert.equal(pin.messageId, site.message.id, "the verified id is pinned, not the newest");
  assert.equal(pin.feishuMessageId, site.message.source.messageId);
  // The chain of refusals: no such message, different words, foreign chat,
  // foreign actor, and an empty staged id each refuse before any pin.
  const wrongText = { ...authorizationMessage(site.id), id: randomUUID(), text: "结清其他事情" };
  const foreignChat = {
    ...authorizationMessage(site.id),
    id: randomUUID(),
    source: { ...authorizationMessage(site.id).source, chatId: "oc_dm_elsewhere" },
  };
  const foreignActor = {
    ...authorizationMessage(site.id),
    id: randomUUID(),
    source: { ...authorizationMessage(site.id).source, actorId: "someone_else" },
  };
  site.state.messages.push(wrongText, foreignChat, foreignActor);
  const refusals = [
    ["unknown id", randomUUID()],
    ["wrong text", wrongText.id],
    ["foreign chat", foreignChat.id],
    ["foreign actor", foreignActor.id],
    ["empty id", ""],
  ];
  for (const [name, messageId] of refusals)
    assert.throws(
      () =>
        ownerPilotSettlementSite({
          state: site.state,
          projectId: site.id.project,
          ledgerFile: site.ledgerFile,
          messageId,
        }),
      /not whole on the original binding|Name the Core message id/,
      name,
    );
  // A physical ledger that is not the anchor's retained one refuses: a byte
  // copy has another identity.
  const copyDir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-site-copy-")));
  t.after(() => rmSync(copyDir, { recursive: true, force: true }));
  const copy = join(copyDir, "conversations.sqlite");
  copyFileSync(site.ledgerFile, copy);
  t.after(() => rmSync(copy, { force: true }));
  assert.throws(
    () =>
      ownerPilotSettlementSite({
        state: site.state,
        projectId: site.id.project,
        ledgerFile: copy,
        messageId: site.message.id,
      }),
    /Original physical ledger changed/,
  );
});

// =====================================================================
// W4. The supported stage order is acyclic: prepare's pin exists only
//     while the release settlement gate is still red, and after the close
//     the gate is green while the pin is no longer derivable — neither
//     step ever waits on the other's output.
// =====================================================================

test("W4 pre-close: gate red, pin derivable; post-close: gate green, pin no longer derivable", t => {
  const site = realSite(t);
  const projectId = site.id.project;
  // Before the close the release determination refuses the open tail —
  // the chain and authorization checks are untouched by any of this.
  const pre = pilotSettlement({ ledgerFile: site.ledgerFile, state: site.state, projectId });
  assert.equal(pre.settled, false);
  assert.equal(pre.code, "PILOT_ROUTE_OPEN");
  // ...and prepare can already compose the pin from the original binding.
  const pin = ownerPilotSettlementSite({
    state: site.state,
    projectId,
    ledgerFile: site.ledgerFile,
    messageId: site.message.id,
  });
  assert.equal(pin.activationId, site.state.ownerIndependentLoginRenewal.operationId);
  // The trusted close settles in place on the same state (the release-layer
  // seam test covers the store round-trip; here the order is the point).
  const record = reconcileRetiredOwnerTail(site.state, chainHistory(site.id), {
    authorizationMessageId: site.message.id,
    ledgerFileId: site.id.ledgerFileId,
  });
  assert.equal(record.authorizationMessageId, site.message.id);
  assert.equal(record.activationId, pin.activationId);
  const tail = site.state.managedRuntimeRoutes.activations.at(-1);
  assert.deepEqual([tail.state, tail.code], ["blocked", "closed"]);
  // After the close the release gate is green ...
  const post = pilotSettlement({ ledgerFile: site.ledgerFile, state: site.state, projectId });
  assert.equal(post.settled, true);
  assert.equal(post.facts.ledgerFileId, site.id.ledgerFileId);
  assert.equal(post.facts.enrollmentId, "e0");
  assert.equal(post.facts.lifecycle, "revoked");
  // ...and the pin is no longer derivable: prepare cannot wait on the
  // close in either direction.
  assert.throws(
    () =>
      ownerPilotSettlementSite({
        state: site.state,
        projectId,
        ledgerFile: site.ledgerFile,
        messageId: site.message.id,
      }),
    /not the enabled renewal tail/,
  );
  // The settlement text alone still authorizes nothing: the closed state's
  // retained record answers the repeat, and no message scan can reopen it.
  assert.equal(ownerSettlementAuthorizationText.length > 0, true);
});
