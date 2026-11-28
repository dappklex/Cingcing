// Independent review of 7aedfad (vs 42b3392) and of 697ce02: the retired
// owner-pilot tail close. Nothing here reaches Feishu, a model or production:
// temporary Core files, a real SQLite ledger, and the fixture composition with
// the normal Main's handlers (the real-handler case runs in a peer child).
//
// Every expectation below is the ACCEPTANCE expectation (what the entry must do),
// so a failing case is a finding, not a test-side error.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { copyFileSync, lstatSync, renameSync } from "node:fs";
import { pilotShape } from "../src/managed-pilot-profile.mjs";
import {
  ConversationStore,
  DatabaseSync,
  Store,
  fileIdentity,
  independentLoginRenewal,
  inspectRetiredTail,
  ownerOperations,
  reconcileRetiredOwnerTail,
  ownerSettlementAuthorization,
  retiredOwnerTailRoute,
  outcome,
  identities,
  coreState,
  authorizationMessage,
  chainHistory,
  chainLedger,
  ledgerDigest,
  storedState,
  authorized,
  legacyOperationId,
} from "./fixtures/retired-tail-close-helpers.mjs";

const isDeepStrictEqualValue = (a, b) => {
  try {
    assert.deepEqual(a, b);
    return true;
  } catch {
    return false;
  }
};

// =====================================================================
// A. The entry (src/main.mjs closeRetiredOwnerPilot) against the acceptance
// =====================================================================

test("A1 [blocking] the entry's in-transaction re-check compares object identity across two Store clones: a fully valid close refuses with atomic_managed_unavailable and writes nothing", async (t) => {
  const id = identities();
  const { state, input } = authorized(id);
  const { store, file } = await storedState(t, state);
  const before = await readFile(file, "utf8");
  // Exactly main.mjs:3746-3758: the evidence is read from one snapshot...
  const raw = store.snapshot();
  const route = retiredOwnerTailRoute(raw, input.activationId);
  const authorization = ownerSettlementAuthorization(raw, id.project, input.authorizationMessageId);
  assert.ok(route, "the enabled tail is found on the snapshot");
  assert.ok(authorization, "the owner's unique authorization is found on the snapshot");
  // ...and exactly main.mjs:3768-3783: re-checked on the transaction's draft
  // (Store.transact clones the state again for the draft; the callback's own
  // ledgerFileId is the anchor's, so only the comparison can refuse here).
  let compared;
  const refused = await store
    .transact((draft) => {
      compared = {
        authorization: ownerSettlementAuthorization(draft, id.project, input.authorizationMessageId),
        route: retiredOwnerTailRoute(draft, input.activationId),
      };
      if (compared.authorization !== authorization || compared.route !== route)
        throw Object.assign(new Error("Atomic managed composition unavailable"), {
          code: "atomic_managed_unavailable",
        });
      reconcileRetiredOwnerTail(draft, chainHistory(id), { ...input, ledgerFileId: id.ledgerFileId });
    })
    .then(() => "committed", (error) => error.code ?? error.message);
  assert.equal(refused, "atomic_managed_unavailable");
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(store.snapshot().ownerPilotSettlement, undefined);
  assert.equal(store.snapshot().managedRuntimeRoutes.activations[5].state, "enabled");
  // The two sides are equal in value and never equal in identity: Store.snapshot()
  // and Store.transact()'s draft are two structuredClone() results (core.mjs:545,
  // 1025, 1042). The same values under isDeepStrictEqual (the control) commit.
  assert.deepEqual(compared.authorization, authorization);
  assert.deepEqual(compared.route, route);
  assert.notEqual(compared.authorization, authorization);
  assert.notEqual(compared.route, route);
  const committed = await store.transact((draft) => {
    if (
      !isDeepStrictEqualValue(ownerSettlementAuthorization(draft, id.project, input.authorizationMessageId), authorization) ||
      !isDeepStrictEqualValue(retiredOwnerTailRoute(draft, input.activationId), route)
    )
      throw Object.assign(new Error("Atomic managed composition unavailable"), {
        code: "atomic_managed_unavailable",
      });
    return reconcileRetiredOwnerTail(draft, chainHistory(id), { ...input, ledgerFileId: id.ledgerFileId });
  });
  assert.equal(committed.approvalId, independentLoginRenewal);
  assert.equal(store.snapshot().ownerPilotSettlement.authorizationMessageId, input.authorizationMessageId);
  assert.equal(store.snapshot().managedRuntimeRoutes.activations[5].code, "closed");
});

test("A2 [pure pin; a finding on 7aedfad, bound at the call site by 697ce02 — see A2b] reconcileRetiredOwnerTail refuses the bare three-key input with 'Retired owner tail unavailable': ledgerFileId is undefined there", (t) => {
  const id = identities();
  const { state, message, input } = authorized(id);
  // pilotShape accepts exactly the three keys the entry names; a fourth is refused.
  assert.equal(pilotShape(input, ["projectId", "activationId", "authorizationMessageId"]), true);
  assert.equal(
    pilotShape({ ...input, ledgerFileId: id.ledgerFileId }, ["projectId", "activationId", "authorizationMessageId"]),
    false,
  );
  assert.equal(input.ledgerFileId, undefined);
  // main.mjs:3783: reconcileRetiredOwnerTail(state, tail.history, input)
  assert.throws(
    () => reconcileRetiredOwnerTail(state, chainHistory(id), input),
    /Retired owner tail unavailable/,
  );
  assert.equal(state.ownerPilotSettlement, undefined);
  assert.equal(state.managedRuntimeRoutes.activations[5].state, "enabled");
  // The same state and history with the ledger identity named: the close lands.
  const record = reconcileRetiredOwnerTail(state, chainHistory(id), {
    ...input,
    ledgerFileId: id.ledgerFileId,
  });
  assert.equal(record.ledgerFileId, id.ledgerFileId);
  assert.equal(state.managedRuntimeRoutes.activations[5].code, "closed");
  assert.equal(message.id, record.authorizationMessageId);
});

test("A2b the entry binds the ledger identity it verified into the reconciliation (the call site names ledgerFileId; 7aedfad hands the bare three-key input, 697ce02 the spread)", async () => {
  const source = await readFile(new URL("../src/main.mjs", import.meta.url), "utf8");
  const call = source.match(/reconcileRetiredOwnerTail\(state, tail\.history, ([^)]*)\)/);
  assert.ok(call, "the entry's reconciliation call is found");
  assert.match(call[1], /ledgerFileId/);
  // The identity is the trusted Context's, never the input's: the entry still
  // accepts exactly the three production keys.
  assert.match(source, /pilotShape\(input, \["projectId", "activationId", "authorizationMessageId"\]\)/);
  assert.match(source, /claimContextAuthorityService\(service\.raw\)\.ledgerFileId/);
});

// The real-handler evidence comes from a peer child
// (fixtures/retired-tail-close-peer.mjs): a Core transaction that refuses inside
// the atomic composition retains it, and a retained composition never releases
// its workers on its own. The parent reads the evidence, then kills the peer.
async function closePeer(t) {
  const base = await mkdtemp(join(tmpdir(), "retired-tail-close-peer-"));
  const p = fork(
    new URL("./fixtures/retired-tail-close-peer.mjs", import.meta.url),
    [],
    { env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "",
    done = false;
  p.stderr.on("data", (b) => {
    stderr = (stderr + b.toString()).slice(-4096);
  });
  // The SQLite experimental warning is not evidence.
  const reportable = () =>
    stderr
      .split("\n")
      .filter((line) => !/ExperimentalWarning|trace-warnings/.test(line))
      .join("\n")
      .trim();
  let resolve, reject;
  const reported = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  void reported.catch(() => {});
  const closed = new Promise((r) => p.once("close", r));
  const stderrClosed = new Promise((r) => p.stderr.once("close", r));
  const exited = new Promise((r) =>
    p.once("exit", (code, signal) => {
      done = true;
      reject(Error("peer exited before evidence"));
      r({ code, signal });
    }),
  );
  p.once("error", reject);
  p.once("message", resolve);
  const bounded = async (value) => {
    let timer;
    try {
      return await Promise.race([
        value,
        new Promise((_, no) => {
          timer = setTimeout(() => no(Error("peer deadline")), 90000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  async function stop() {
    if (!done) p.kill("SIGKILL");
    await bounded(Promise.all([exited, closed, stderrClosed]));
    await rm(base, { recursive: true, force: true });
  }
  t.after(stop);
  p.send({ base });
  return {
    async next() {
      try {
        return await bounded(reported);
      } catch (error) {
        throw new Error(`${error.message}\n${stderr}`, { cause: error });
      }
    },
    stderr: () => stderr,
    reportable,
  };
}

test("A3 [blocking] the real close-owner-pilot handler (fixture Main, real Context worker over the seeded six-row ledger): the trusted owner's close of the production-shaped tail must settle in place; every pre-check refusal writes nothing; no activation starts", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t);
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true, "registered only with ownerPilotStartupInputs");
  assert.equal(r.historyRows, 6);
  assert.equal(r.identityKept, true, "the Context worker's open keeps the anchor's physical identity");
  // Pre-check refusals, each before any Core transaction. The site pins the
  // one verified authorization, so the entry naming any other project, tail
  // or message id — however whole and valid — is a mismatch before anything
  // is read (the A4 pin; the peer configures the pin the acceptance expects).
  assert.deepEqual(r.pre, {
    otherProject: "pilot_settlement_mismatch",
    staleActivation: "pilot_settlement_mismatch",
    unknownMessage: "pilot_settlement_mismatch",
    extraKey: "atomic_managed_unavailable",
    siteStale: "OWNER_PILOT_SITE_STALE",
  });
  assert.equal(r.coreUnchangedAfterPre, true);
  assert.equal(r.ledgerUnchangedAfterPre, true);
  // Differential control: with only the physical evidence broken (one exit
  // receipt missing), the same call refuses at the Context read.
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  assert.equal(r.ledgerHealed, true);
  assert.equal(r.coreUnchangedAfterControl, true);
  assert.equal(r.draftComparison.found, true, "both facts are found on the transaction's draft");
  assert.equal(r.coreUnchangedAfterDraftComparison, true);
  // The acceptance: the trusted close lands in place.
  assert.equal(
    r.result.refused,
    undefined,
    `the trusted close must settle; it refused with ${JSON.stringify(r.result.refused)} ` +
      `(control with broken physical evidence → ${r.control}, i.e. service, snapshot, ` +
      `authorization, ledger identity and the Context read all passed; repeat → ${r.repeat}; ` +
      `close() → ${JSON.stringify(r.close)}; snapshot vs transaction draft on this very composition: ` +
      `${JSON.stringify(r.draftComparison)}; stderr: ${child.reportable()})`,
  );
  assert.equal(r.result.settled.status, "settled");
  assert.deepEqual(r.result.settled.settlement, r.settlement);
  assert.equal(r.settlement.approvalId, independentLoginRenewal);
  assert.equal(r.settlement.authorizationMessageId, r.messageId);
  assert.equal(r.settlement.ledgerFileId, r.ledgerFileId);
  assert.deepEqual(
    r.activations,
    Array.from({ length: 6 }, () => ["blocked", "closed"]),
  );
  assert.equal(r.coreUnchangedAfterMain, false);
  assert.equal(r.ledgerUnchangedAfterMain, true, "the close writes Core only");
  assert.equal(r.sends, 0);
  assert.equal(r.models, 0);
});

test("A3b [consequence of A1, real handler] after the close the composition is unharmed: the repeat re-settles the retained record, a substituted message id is refused, an unrelated Core write still commits and close() releases", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t);
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  // The idempotent repeat: the same pinned id re-settles the retained record
  // with nothing rewritten; the redelivered copy's id cannot substitute the
  // authorization that settled.
  assert.equal(
    r.repeat.refused,
    undefined,
    `the repeat must re-settle; it refused with ${JSON.stringify(r.repeat)}; stderr: ${child.reportable()}`,
  );
  assert.equal(r.repeat.settled.status, "settled");
  assert.deepEqual(r.repeat.settled.settlement, r.result.settled.settlement);
  assert.equal(r.substitute.refused, "pilot_settlement_mismatch");
  assert.equal(r.foreignProject.refused, "pilot_settlement_mismatch");
  assert.deepEqual(r.settlement, r.result.settled.settlement);
  // An expected refusal never poisons the write gate: an unrelated Core write
  // still commits through the same composition, and close() releases it.
  assert.deepEqual(
    { lateWrite: r.lateWrite, close: r.close },
    { lateWrite: "committed", close: "released" },
    `after the close (${JSON.stringify(r.result)}): an unrelated Core write → ${r.lateWrite}, close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()}`,
  );
  assert.notEqual(r.substitute.refused, "writer_cleanup_unconfirmed");
});

// =====================================================================
// B. Core: the enabled→closed transition and the settlement through a real
//    Store transaction (what the entry would commit if A1/A2 were absent)
// =====================================================================

test("B1 Core commits the close as one transaction: the tail turns blocked/closed, the settlement is bound to it, reloads, and is immutable; a repeat returns the retained record", async (t) => {
  const id = identities();
  const { state, input } = authorized(id);
  const { store, file } = await storedState(t, state);
  const history = chainHistory(id);
  const before = JSON.parse(JSON.stringify(state));
  const first = await store.transact((draft) =>
    reconcileRetiredOwnerTail(draft, history, { ...input, ledgerFileId: id.ledgerFileId }),
  );
  assert.equal(first.approvalId, independentLoginRenewal);
  const onDisk = JSON.parse(await readFile(file, "utf8"));
  assert.equal(onDisk.ownerPilotSettlement.evidenceDigest, first.evidenceDigest);
  assert.deepEqual(
    onDisk.managedRuntimeRoutes.activations.map((r) => [r.state, r.code]),
    Array.from({ length: 6 }, () => ["blocked", "closed"]),
  );
  assert.equal(onDisk.managedRuntimeRoutes.activations.length, 6);
  // The R9 uncertain operation record and the five operations are unchanged.
  assert.deepEqual(onDisk.ownerIndependentTrial, before.ownerIndependentTrial);
  assert.deepEqual(ownerOperations(onDisk), ownerOperations(before));
  assert.deepEqual(onDisk.ownerPilotLedger, before.ownerPilotLedger);
  // Reload: the sealed state is valid Core state on its own.
  const reloaded = new Store(file);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot().ownerPilotSettlement, first);
  // Repeat: the same close returns the retained settlement and changes nothing.
  const bytes = await readFile(file, "utf8");
  const second = await reloaded.transact((draft) =>
    reconcileRetiredOwnerTail(draft, history, { ...input, ledgerFileId: id.ledgerFileId }),
  );
  assert.deepEqual(second, first);
  assert.equal(await readFile(file, "utf8"), bytes);
});

// =====================================================================
// C. The authorization fact
// =====================================================================

test("C1 an old authorization (sent long before the tail existed) still authorizes: nothing binds the message to this close in time or to this tail", async (t) => {
  const id = identities();
  const { state, input } = authorized(id);
  const message = state.messages[0];
  // Sent a week before the renewal operation was even confirmed.
  message.createdAt = 1795792000000 - 7 * 86_400_000;
  const { store } = await storedState(t, state);
  const record = await store.transact((draft) =>
    reconcileRetiredOwnerTail(draft, chainHistory(id), { ...input, ledgerFileId: id.ledgerFileId }),
  );
  assert.equal(record.authorizationMessageId, message.id);
  assert.equal(record.settledAt >= message.createdAt, true);
});

test("C2 the pinned message id is the authorization fact: the same words elsewhere neither invalidate it nor substitute it, a recovered copy and a text-only claim are not the fact", (t) => {
  const id = identities();
  const { state, input, message } = authorized(id);
  const close = (s, messageId = input.authorizationMessageId) =>
    reconcileRetiredOwnerTail(s, chainHistory(id), {
      ...input,
      authorizationMessageId: messageId,
      ledgerFileId: id.ledgerFileId,
    });
  // Another project's owner says the same words: the pinned fact stands and
  // the close binds exactly the pinned id.
  const other = coreState(id);
  other.messages.push(
    message,
    {
      ...authorizationMessage(id),
      id: randomUUID(),
      projectId: "other-project",
      source: { ...authorizationMessage(id).source, chatId: "oc_else", actorId: "someone" },
    },
  );
  assert.equal(close(other).authorizationMessageId, message.id);
  // The same words twice on the anchor chat (a redelivery recorded twice):
  // each pinned id verifies itself, the settlement binds the pinned one, and
  // the redelivered copy neither invalidates nor replaces it.
  const twice = coreState(id);
  const first = authorizationMessage(id);
  const redelivered = { ...authorizationMessage(id), id: randomUUID() };
  twice.messages.push(first, redelivered);
  assert.equal(ownerSettlementAuthorization(twice, id.project, first.id), first);
  assert.equal(ownerSettlementAuthorization(twice, id.project, redelivered.id), redelivered);
  assert.equal(close(twice, first.id).authorizationMessageId, first.id);
  // After settlement a repeat naming the other copy cannot ride the retained
  // record: the contract returns the record bound to the pinned id, and the
  // entry refuses the substituted id outright (pinned on the real handler, A3b).
  assert.equal(close(twice, redelivered.id).authorizationMessageId, first.id);
  // A recovered (offline backlog) copy of the owner's message is not the fact:
  // the live Feishu intake is part of the verification, text alone claims nothing.
  const recovered = coreState(id);
  const recoveredMessage = authorizationMessage(id, {
    source: { ...authorizationMessage(id).source, source: "feishu-recovered" },
  });
  recovered.messages.push(recoveredMessage);
  assert.equal(
    ownerSettlementAuthorization(recovered, id.project, recoveredMessage.id),
    undefined,
  );
  assert.throws(
    () => close(recovered, recoveredMessage.id),
    /Retired owner tail unavailable/,
  );
  // A wrong id cannot ride the pinned fact's words.
  assert.equal(ownerSettlementAuthorization(state, id.project, randomUUID()), undefined);
  assert.equal(state.ownerPilotSettlement, undefined);
});

test("C3 the authorization follows the anchor's owner and chat, not the project's current ones: Core accepts a re-bound project, the new owner cannot authorize, the anchor owner still can", async (t) => {
  const id = identities();
  // The project's owner changed after the anchor was written; the anchor keeps
  // the original owner (core.mjs never cross-checks the two).
  const rebound = coreState(id, { projectOwner: "next-owner" });
  const { store } = await storedState(t, rebound);
  assert.equal(store.snapshot().projects[0].ownerId, "next-owner");
  assert.equal(store.snapshot().ownerPilotLedger.ownerId, id.owner);
  const base = authorizationMessage(id);
  const fromNext = authorizationMessage(id, {
    source: { ...base.source, actorId: "next-owner" },
  });
  const fromAnchor = authorizationMessage(id);
  const closeFor = (messageId) => ({
    projectId: id.project,
    activationId: rebound.ownerIndependentLoginRenewal.operationId,
    authorizationMessageId: messageId,
    ledgerFileId: id.ledgerFileId,
  });
  // Only the new project owner's words on the anchor chat: not an authorization.
  const nextOnly = store.snapshot();
  nextOnly.messages.push(fromNext);
  assert.equal(ownerSettlementAuthorization(nextOnly, id.project, fromNext.id), undefined);
  assert.throws(
    () => reconcileRetiredOwnerTail(nextOnly, chainHistory(id), closeFor(fromNext.id)),
    /Retired owner tail unavailable/,
  );
  // The anchor owner — no longer the project's owner — still authorizes, and
  // the close commits through Core with the re-bound project row.
  const committed = await store.transact((draft) => {
    draft.messages.push(fromAnchor);
    return reconcileRetiredOwnerTail(draft, chainHistory(id), closeFor(fromAnchor.id));
  });
  assert.equal(committed.authorizationMessageId, fromAnchor.id);
});

// =====================================================================
// D. The physical chain
// =====================================================================

test("D1 inspectRetiredTail reads the whole chain without writing and keeps the R9 uncertain row as it was", (t) => {
  const { ledgerFile, db, id } = chainLedger(t);
  const before = ledgerDigest(ledgerFile);
  const tail = inspectRetiredTail(db, id.project);
  assert.equal(tail.code, "auth_grant_deadline");
  assert.equal(tail.history.length, 6);
  assert.equal(tail.loginLaunchId, tail.launchId);
  assert.deepEqual(
    tail.processExits.map((p) => p.receipt),
    ["receipt:exit-a-5", "receipt:exit-b-5"],
  );
  // The depth-3 row is the R9 uncertain turn, accepted and physically stopped.
  const r9 = db
    .prepare("SELECT status, uncertain_reason, terminal_receipt, writer_held FROM managed_turns WHERE id='mt3'")
    .get();
  assert.deepEqual({ ...r9 }, {
    status: "uncertain",
    uncertain_reason: "physical_stop_unreconciled",
    terminal_receipt: null,
    writer_held: 0,
  });
  assert.equal(ledgerDigest(ledgerFile), before);
});

test("D3 the tail's deadline must be the zero-submission shape: a submission, a launch reference, a live process, a login-start code or a foreign link all refuse", (t) => {
  const cases = [
    ["UPDATE managed_dispatches SET launch='l5' WHERE id='d5'"],
    ["UPDATE managed_dispatches SET session='s3' WHERE id='d5'"],
    ["UPDATE managed_dispatches SET code='auth_login_start_rpc_failed' WHERE id='d5'"],
    ["UPDATE managed_processes SET exit_receipt=NULL WHERE launch='l5' AND role='probe'"],
    ["UPDATE managed_launches SET state='active' WHERE id='l5'"],
    // The tail's enrollment still enabled: no lifecycle row at all.
    ["DELETE FROM managed_enrollment_lifecycle WHERE enrollment='e5'"],
    ["UPDATE managed_owner_successor_operations SET evidence='0'", "immutable"],
  ];
  for (const [sql, expected] of cases) {
    const { db, id } = chainLedger(t);
    if (expected === "immutable") {
      assert.throws(() => db.exec(sql), /immutable successor operation/);
      db.close();
      continue;
    }
    db.exec(sql);
    assert.throws(() => inspectRetiredTail(db, id.project), Error, sql);
    db.close();
  }
});

// =====================================================================
// E. The window between the evidence read and the Core transaction
// =====================================================================

test("E1 a Core change between the evidence read and the transaction is caught on the draft: a fact change refuses with nothing written, window noise does not disturb the pinned close", async (t) => {
  const id = identities();
  const { state, input, message } = authorized(id);
  const { store, file } = await storedState(t, state);
  const history = chainHistory(id);
  const close = { ...input, ledgerFileId: id.ledgerFileId };
  // Evidence read at T1 (snapshot), then the owner's second identical message
  // lands at T2 before the transaction runs: the same words elsewhere are
  // window noise — the pinned fact is untouched and the close still binds it.
  assert.ok(ownerSettlementAuthorization(store.snapshot(), id.project, input.authorizationMessageId));
  await store.transact((draft) => {
    draft.messages.push(authorizationMessage(id));
  });
  const settled = await store.transact((draft) =>
    reconcileRetiredOwnerTail(draft, history, close),
  );
  assert.equal(settled.authorizationMessageId, input.authorizationMessageId);
  // A fact change in the window is different: the pinned authorization itself
  // no longer verifies (its status moved on after T1), so the close refuses
  // with nothing written.
  const drifted = authorized(id);
  const driftedStore = await storedState(t, drifted.state);
  const driftedClose = { ...drifted.input, ledgerFileId: id.ledgerFileId };
  assert.ok(
    ownerSettlementAuthorization(
      driftedStore.store.snapshot(),
      id.project,
      drifted.input.authorizationMessageId,
    ),
  );
  await driftedStore.store.transact((draft) => {
    draft.messages.find((m) => m.id === drifted.message.id).status = "queued";
  });
  const bytes = await readFile(driftedStore.file, "utf8");
  await assert.rejects(
    () =>
      driftedStore.store.transact((draft) =>
        reconcileRetiredOwnerTail(draft, history, driftedClose),
      ),
    /Retired owner tail unavailable/,
  );
  assert.equal(await readFile(driftedStore.file, "utf8"), bytes);
  // Another change in the window: the anchor's ledger identity is not the one read.
  const other = identities({ ledgerFileId: "c".repeat(64) });
  const second = await storedState(t, authorized(other).state);
  await assert.rejects(
    () =>
      second.store.transact((draft) =>
        reconcileRetiredOwnerTail(draft, history, { ...close, ledgerFileId: id.ledgerFileId }),
      ),
    /Retired owner tail unavailable/,
  );
  assert.equal(JSON.parse(await readFile(second.file, "utf8")).ownerPilotSettlement, undefined);
  // The tail closed by another writer in the window: the idempotent branch
  // returns the retained settlement and rewrites nothing.
  const own = authorized(id);
  const third = await storedState(t, own.state);
  const ownClose = { ...own.input, ledgerFileId: id.ledgerFileId };
  const first = await third.store.transact((draft) => reconcileRetiredOwnerTail(draft, history, ownClose));
  const sealed = await readFile(third.file, "utf8");
  const again = await third.store.transact((draft) => reconcileRetiredOwnerTail(draft, history, ownClose));
  assert.deepEqual(again, first);
  assert.equal(await readFile(third.file, "utf8"), sealed);
});

test("E2 a ledger swapped under the path is refused by identity, and the swapped-in file is never read as the anchor's", (t) => {
  const { dir, ledgerFile, db, id } = chainLedger(t);
  db.close();
  const store = new ConversationStore(ledgerFile);
  t.after(() => store.close());
  const ledgerFileId = store.ledgerFileId;
  id.ledgerFileId = fileIdentity(lstatSync(ledgerFile, { bigint: true }));
  assert.equal(ledgerFileId, id.ledgerFileId);
  const first = store.inspectRetiredOwnerPilot({ ledgerFileId, projectId: id.project });
  assert.equal(first.history.length, 6);
  // Another physical file now sits at the path (a restore, a copy-back).
  const other = join(dir, "restored.sqlite");
  copyFileSync(ledgerFile, other);
  renameSync(other, ledgerFile);
  assert.throws(
    () => store.inspectRetiredOwnerPilot({ ledgerFileId, projectId: id.project }),
    /Original ledger unavailable/,
  );
  // A reader of the swapped-in file has its own identity; neither side can be
  // mistaken for the other.
  const restored = new ConversationStore(ledgerFile);
  t.after(() => restored.close());
  assert.notEqual(restored.ledgerFileId, ledgerFileId);
  assert.throws(
    () => restored.inspectRetiredOwnerPilot({ ledgerFileId, projectId: id.project }),
    /Original ledger unavailable/,
  );
  assert.equal(
    restored.inspectRetiredOwnerPilot({ ledgerFileId: restored.ledgerFileId, projectId: id.project }).history.length,
    6,
  );
});

test("E3 the read is refused under a foreign, missing or malformed ledger identity", (t) => {
  const { ledgerFile, db, id } = chainLedger(t);
  db.close();
  const store = new ConversationStore(ledgerFile);
  t.after(() => store.close());
  const ledgerFileId = store.ledgerFileId;
  for (const bad of ["f".repeat(64), undefined, "", "a"]) {
    assert.throws(
      () => store.inspectRetiredOwnerPilot({ ledgerFileId: bad, projectId: id.project }),
      /Original ledger unavailable/,
    );
  }
  // A read without its project is refused by the evidence (the control protocol
  // refuses the shape before it reaches the store).
  assert.throws(() => store.inspectRetiredOwnerPilot({ ledgerFileId }), Error);
});

test("E4 a wrong generation or another project is refused: the read is scoped to the ledger's own project and to one chain", (t) => {
  const { db, id } = chainLedger(t);
  assert.throws(() => inspectRetiredTail(db, "other-project"), Error);
  // Two tails in one ledger cannot even be written: the schema holds one
  // enrollment per approval.
  assert.throws(
    () =>
      db.prepare(
        "INSERT INTO managed_enrollments(id,conversation,approval,owner,authorization_version,workspace,profile,enabled_after) VALUES('e5b','c5',?,?,1,?,'profile',0)",
      ).run(independentLoginRenewal, id.owner, id.workspace),
    /UNIQUE constraint failed: managed_enrollments\.approval/,
  );
  assert.equal(inspectRetiredTail(db, id.project).history.length, 6);
});
