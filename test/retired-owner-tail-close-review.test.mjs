// Independent review of the retired owner-pilot tail close: 7aedfad (vs
// 42b3392), 697ce02, the A1 fix acaa7da (7aedfad → 9ee3577 → acaa7da), and the
// A4 fix 7a78578 (the site pin: the trusted composition's config names the one
// verified message, the entry only compares).
// Nothing here reaches Feishu, a model or production: temporary Core files, a
// real SQLite ledger, and the fixture composition with the normal Main's
// handlers (the real-handler cases run in a peer child).
//
// Every expectation below is the ACCEPTANCE expectation (what the entry must do),
// so a failing case is a finding, not a test-side error. The red controls are
// the same file on earlier commits: on 7aedfad A3/A3b/W1/W2 are red because the
// in-transaction reference comparison poisons the write gate; on acaa7da the
// pre-check codes differ and A4 is red (the old same-text id settles).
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

test("A1 [the 7aedfad mechanism, Store-level] an in-transaction re-check by object identity across two Store clones refuses a fully valid close with atomic_managed_unavailable and writes nothing; the same facts by value commit (acaa7da's re-check)", async (t) => {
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
async function closePeer(t, scenario = "main") {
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
  p.send({ base, scenario });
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

test("A3 [blocking on 7aedfad] the real close-owner-pilot handler (fixture Main, real Context worker over the seeded six-row ledger): the trusted owner's close of the production-shaped tail must settle in place with the same words present elsewhere; every pre-check refusal writes nothing; after the close exactly the tail route and the settlement differ; no activation starts", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "main");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true, "registered only with ownerPilotStartupInputs");
  assert.equal(r.historyRows, 6);
  assert.equal(r.identityKept, true, "the Context worker's open keeps the anchor's physical identity");
  // Pre-check refusals, each before any Core transaction. The site pins the
  // one verified authorization, so the entry naming any other project, tail or
  // message id — however whole and valid, however identical its words (another
  // chat, another actor, another project, a newer redelivery) — is a mismatch
  // before anything is read. The entry cannot carry the trust fields itself: a
  // pin field, a whole pin object naming an old message, an accessor in place
  // of the message id and a prototype-borne owner are each refused by the
  // input's shape.
  assert.deepEqual(r.pre, {
    otherProject: "pilot_settlement_mismatch",
    staleActivation: "pilot_settlement_mismatch",
    unknownMessage: "pilot_settlement_mismatch",
    extraKey: "atomic_managed_unavailable",
    pinField: "atomic_managed_unavailable",
    pinObject: "atomic_managed_unavailable",
    getterId: "atomic_managed_unavailable",
    protoInput: "atomic_managed_unavailable",
    newer: "pilot_settlement_mismatch",
    otherChat: "pilot_settlement_mismatch",
    otherActor: "pilot_settlement_mismatch",
    otherProjectWords: "pilot_settlement_mismatch",
    siteStale: "OWNER_PILOT_SITE_STALE",
  });
  assert.equal(r.coreUnchangedAfterPre, true);
  assert.equal(r.ledgerUnchangedAfterPre, true);
  // Differential control: with only the physical evidence broken (one exit
  // receipt missing), the same call refuses at the Context read.
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  assert.equal(r.ledgerHealed, true);
  assert.equal(r.coreUnchangedAfterControl, true);
  // The acceptance: the trusted close lands in place.
  assert.equal(
    r.result.refused,
    undefined,
    `the trusted close must settle; it refused with ${JSON.stringify(r.result.refused)} ` +
      `(control with broken physical evidence → ${r.control}, i.e. service, snapshot, ` +
      `authorization, ledger identity and the Context read all passed; repeat → ${JSON.stringify(r.repeat)}; ` +
      `late Core write → ${r.lateWrite}; close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()})`,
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
  // After the success the old unknowns are as they were: the ONLY difference
  // between the state before and after the close is the tail route's
  // state/code and the added settlement — every other record (the five
  // operations, the R9 uncertain trial record, the anchor, all pre-existing
  // messages including the other same-text ones, deliveries, decisions) is
  // untouched, and the physical ledger (R9 uncertain row included) keeps its
  // digest.
  assert.deepEqual(r.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ]);
  assert.equal(r.ledgerUnchangedAfterMain, true, "the close writes Core only");
  assert.equal(r.sends, 0);
  assert.equal(r.models, 0);
});

test("A3b [consequence of A1, real handler] after the close the composition is unharmed: the repeat returns the retained record without writing, a substituted (newer) same-text id, another generation and another project are refused as pilot_settlement_mismatch without writing, a later Core write still commits and close() releases", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "main");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.settled?.status, "settled", `the close must settle first: ${JSON.stringify(r.result)}; stderr: ${child.reportable()}`);
  const shape = (v) =>
    v?.refused !== undefined ? { refused: v.refused } : { status: v?.settled?.status };
  assert.deepEqual(
    {
      repeat: shape(r.repeat),
      substitute: shape(r.substitute),
      otherGeneration: shape(r.otherGeneration),
      foreignProject: shape(r.foreignProject),
      coreUnchangedAfterRepeat: r.coreUnchangedAfterRepeat,
      coreUnchangedAfterRepeats: r.coreUnchangedAfterRepeats,
      ledgerUnchangedAfterRepeats: r.ledgerUnchangedAfterRepeats,
      lateWrite: r.lateWrite,
      close: r.close,
    },
    {
      repeat: { status: "settled" },
      substitute: { refused: "pilot_settlement_mismatch" },
      otherGeneration: { refused: "pilot_settlement_mismatch" },
      foreignProject: { refused: "pilot_settlement_mismatch" },
      coreUnchangedAfterRepeat: true,
      coreUnchangedAfterRepeats: true,
      ledgerUnchangedAfterRepeats: true,
      lateWrite: "committed",
      close: "released",
    },
    `after the close (${JSON.stringify(r.result)}): repeat → ${JSON.stringify(r.repeat)}, an unrelated Core write → ${r.lateWrite}, close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()}`,
  );
  // The repeat is the very record that was written once, not a second write.
  assert.deepEqual(r.repeat.settled.settlement, r.settlement);
  assert.notEqual(r.repeat, "writer_cleanup_unconfirmed");
});

test("A3c [red control anchor: the first review's composition, the verified message and nothing else; real handler] the trusted close settles, the repeat is the retained record, a later Core write commits and close() releases (7aedfad: writer_cleanup_unconfirmed, composition retained)", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "unique");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.pre, {
    otherProject: "pilot_settlement_mismatch",
    staleActivation: "pilot_settlement_mismatch",
    unknownMessage: "pilot_settlement_mismatch",
    extraKey: "atomic_managed_unavailable",
    pinField: "atomic_managed_unavailable",
    pinObject: "atomic_managed_unavailable",
    getterId: "atomic_managed_unavailable",
    protoInput: "atomic_managed_unavailable",
    siteStale: "OWNER_PILOT_SITE_STALE",
  });
  assert.equal(r.control, "pilot_predecessor_unconfirmed", "service, snapshot, authorization, ledger identity and the Context read all pass");
  assert.equal(
    r.result.refused,
    undefined,
    `the trusted close must settle; it refused with ${JSON.stringify(r.result.refused)} ` +
      `(control with broken physical evidence → ${r.control}; repeat → ${JSON.stringify(r.repeat)}; ` +
      `late Core write → ${JSON.stringify(r.lateWrite)}; close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()})`,
  );
  assert.equal(r.result.settled.status, "settled");
  assert.equal(r.settlement.authorizationMessageId, r.messageId);
  assert.deepEqual(r.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ]);
  assert.deepEqual(r.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.equal(r.ledgerUnchangedAfterMain, true);
  assert.deepEqual(r.repeat.settled?.settlement, r.settlement);
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("A4 [A4, real handler: the site pin 7a78578; red on acaa7da — there the old id settles] the oldid counterexample: an OLD whole-valid same-text message (the anchor owner, the anchor p2p chat, a week before the verified 19:47 one) is in Core and Core also carries a fake pin naming it — the old id is refused as a mismatch with nothing written; the verified id settles and the record binds exactly it; the repeat is idempotent; the old id afterwards is refused; the decoy and the fake pin stay as they were", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "oldid");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.statePinSeeded, true);
  assert.equal(r.pre.unknownMessage, "pilot_settlement_mismatch");
  assert.equal(r.pre.siteStale, "OWNER_PILOT_SITE_STALE");
  assert.equal(r.coreUnchangedAfterPre, true);
  assert.equal(r.control, "pilot_predecessor_unconfirmed", "the verified source, identity and Context read all pass on this composition");
  // The counterexample fact stands: the old message verifies whole on its own;
  // only the site's pin stands between it and the immutable record.
  assert.equal(r.old.verifiesWhole, true);
  assert.equal(r.old.createdAt < r.old.pinnedCreatedAt, true);
  assert.deepEqual(
    r.old.attempt,
    { refused: "pilot_settlement_mismatch" },
    `an OLD same-text message id (createdAt ${r.old.createdAt}, the verified one ${r.old.pinnedCreatedAt}) obtained the authorization: ` +
      `${JSON.stringify(r.old.attempt)}; the settlement written binds authorizationMessageId=${r.settlement?.authorizationMessageId} (old id ${r.messageIds.old}); stderr: ${child.reportable()}`,
  );
  assert.equal(r.old.settlementAfterAttempt, null);
  assert.deepEqual(r.old.tailAfterAttempt, ["enabled", "enabled"]);
  assert.equal(r.coreUnchangedAfterOld, true);
  assert.equal(r.ledgerUnchangedAfterOld, true);
  // The verified id settles; everything else is as it was.
  assert.equal(
    r.result.refused,
    undefined,
    `the verified close must settle; it refused with ${JSON.stringify(r.result.refused)}; stderr: ${child.reportable()}`,
  );
  assert.equal(r.settlement.authorizationMessageId, r.messageId);
  assert.equal(r.settlement.authorizationMessageId, r.pin.messageId);
  assert.notEqual(r.settlement.authorizationMessageId, r.messageIds.old);
  assert.deepEqual(r.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ]);
  assert.deepEqual(r.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.deepEqual(r.repeat.settled?.settlement, r.settlement);
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.deepEqual(r.thenOld, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterThenOld, true);
  assert.equal(r.decoyUntouched, true, "the decoy copy stays as it was");
  assert.equal(r.statePinUntouched, true, "the fake pin inside Core state is neither used nor removed");
  assert.equal(r.ledgerUnchangedAfterRepeats, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

// =====================================================================
// P. The site pin (7a78578): the trust fields arrive only through the
//    trusted composition's config; the entry only compares
// =====================================================================

test("P1 [source] the pin is read from the composition config alone and copied at creation; the entry refuses an unpinned site, compares the caller's three facts against the pin before anything is read, and still accepts exactly the three production keys", async () => {
  const source = await readFile(new URL("../src/main.mjs", import.meta.url), "utf8");
  const reads = source.split("\n").filter((line) => line.includes("ownerPilotSettlementSite"));
  assert.ok(reads.length >= 3, "the allowlist entry, the copy and the proxy check");
  for (const line of reads)
    assert.match(line, /config\.ownerPilotSettlementSite|"ownerPilotSettlementSite"/, `read from elsewhere: ${line.trim()}`);
  assert.match(
    source,
    /const settlementSite = config\.ownerPilotSettlementSite === undefined \? undefined :\s*Object\.freeze\(\{ \.\.\.config\.ownerPilotSettlementSite \}\)/,
  );
  assert.match(source, /if \(!site\) throw preparationError\("pilot_settlement_unpinned"\)/);
  assert.match(source, /input\.projectId !== site\.projectId/);
  assert.match(source, /input\.activationId !== site\.activationId/);
  assert.match(source, /input\.authorizationMessageId !== site\.messageId/);
  // The caller's message id is only ever compared, never used to look anything up.
  const uses = source.split("\n").filter((line) => line.includes("input.authorizationMessageId"));
  assert.ok(uses.length > 0);
  for (const line of uses)
    assert.match(line, /[=!]==?\s*input\.authorizationMessageId|input\.authorizationMessageId\s*[=!]==?/, line.trim());
  assert.match(source, /pilotShape\(input, \["projectId", "activationId", "authorizationMessageId"\]\)/);
  // The authorization, the route and the settlement record are built from the pin.
  assert.match(source, /ownerSettlementAuthorization\(\s*raw,\s*site\.projectId,\s*site\.messageId,?\s*\)/);
  assert.match(source, /authorizationMessageId: site\.messageId/);
});

test("P2 [real handler] a site without a pin cannot settle at all: pilot_settlement_unpinned before anything is read (the trust fields are not inferred from Core), nothing written, the tail stays enabled, a later Core write commits and close() releases", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "unpinned");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true);
  assert.deepEqual(
    {
      refusal: r.refusal,
      repeat: r.refusalRepeat,
      pre: [r.pre.otherProject, r.pre.staleActivation, r.pre.unknownMessage, r.control],
      core: r.coreUnchangedAfterRefusal,
      ledger: r.ledgerUnchangedAfterRefusal,
      settlement: r.settlement,
      lateWrite: r.lateWrite,
      close: r.close,
      contextClosed: r.contextClosed,
    },
    {
      refusal: { refused: "pilot_settlement_unpinned" },
      repeat: { refused: "pilot_settlement_unpinned" },
      pre: Array.from({ length: 4 }, () => "pilot_settlement_unpinned"),
      core: true,
      ledger: true,
      settlement: null,
      lateWrite: "committed",
      close: "released",
      contextClosed: true,
    },
    `unpinned → ${JSON.stringify(r.refusal)}; late Core write → ${r.lateWrite}; close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()}`,
  );
  assert.deepEqual(
    r.activations,
    [...Array.from({ length: 5 }, () => ["blocked", "closed"]), ["enabled", "enabled"]],
  );
});

test("P3 [real handler] Core state cannot supply the trust fields: with a fake pin inside state.json naming the old same-text message and no composition pin, the entry still refuses unpinned, writes nothing, and leaves the fake key untouched", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "statepin");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.statePinSeeded, true);
  assert.deepEqual(r.refusal, { refused: "pilot_settlement_unpinned" }, `stderr: ${child.reportable()}`);
  assert.equal(r.coreUnchangedAfterRefusal, true);
  assert.equal(r.ledgerUnchangedAfterRefusal, true);
  assert.equal(r.settlement, null);
  assert.equal(r.statePinRetained, true);
  assert.deepEqual(
    r.activations,
    [...Array.from({ length: 5 }, () => ["blocked", "closed"]), ["enabled", "enabled"]],
  );
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("P4 [real handler] a pin naming another physical ledger than the one the trusted Context worker opened is refused before the Context read, writes nothing, and the composition stays usable", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "pinledger");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  // The Context worker opened the anchor's physical ledger; only the pin differs.
  assert.equal(r.contextIdentity, r.ledgerFileId);
  assert.equal(r.anchorIdentity, r.ledgerFileId);
  assert.equal(r.control, "atomic_managed_unavailable", "refused before the Context read");
  assert.deepEqual(r.refusal, { refused: "atomic_managed_unavailable" }, `stderr: ${child.reportable()}`);
  assert.equal(r.coreUnchangedAfterRefusal, true);
  assert.equal(r.ledgerUnchangedAfterRefusal, true);
  assert.equal(r.settlement, null);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("P5 [real handler; red on acaa7da without a pin — there Core's re-pointed anchor alone settles] another physical ledger cannot substitute the pinned one: the ledger file was replaced by a copy before the Context worker opened it and Core's anchor was re-pointed to the replacement, the pin still names the original — refused, nothing written, the composition stays usable", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "otherledger");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ledgerReplaced, true);
  assert.equal(r.identityKept, true, "the Context worker opened the replacement");
  assert.equal(r.contextIdentity, r.anchorIdentity, "Core's anchor agrees with the physical file");
  assert.notEqual(r.contextIdentity, r.ledgerFileId, "…which is not the ledger the site pinned");
  assert.equal(r.pin.ledgerFileId, r.ledgerFileId);
  assert.deepEqual(r.refusal, { refused: "atomic_managed_unavailable" }, `another physical ledger settled the close; stderr: ${child.reportable()}`);
  assert.deepEqual(r.oldOnForeignLedger, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterRefusal, true);
  assert.equal(r.ledgerUnchangedAfterRefusal, true);
  assert.equal(r.settlement, null);
  assert.deepEqual(
    r.activations,
    [...Array.from({ length: 5 }, () => ["blocked", "closed"]), ["enabled", "enabled"]],
  );
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("P6 [real handler] the pin is the one taken at creation: the caller's pin object mutated after the composition was built (naming the old message, another owner) changes nothing — the old id is refused, the verified id settles and the record binds the original pinned id", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "mutate");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.pinMutatedAfterCreation, {
    ...r.pin,
    messageId: r.messageIds.old,
    feishuMessageId: "om_old",
    ownerId: "someone",
  });
  assert.equal(r.result.settled?.status, "settled", `the pinned close must settle: ${JSON.stringify(r.result)}; stderr: ${child.reportable()}`);
  assert.equal(r.settlement.authorizationMessageId, r.pin.messageId);
  assert.equal(r.settlement.authorizationMessageId, r.messageId);
  assert.notEqual(r.settlement.authorizationMessageId, r.messageIds.old);
  assert.deepEqual(r.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ]);
  assert.deepEqual(r.repeat.settled?.settlement, r.settlement);
  assert.deepEqual(r.thenOld, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterThenOld, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("P7 [real handler] the pinned Core message's original Feishu message id is part of the fact: with that id changed on disk (the Core message id unchanged) and the pin keeping the verified one, the close is refused with nothing written and the composition stays usable", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "feishudrift");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pin.messageId, r.messageId, "the Core message id is still the pinned one");
  assert.equal(r.pinnedFeishuId, "om_drifted");
  assert.equal(r.pin.feishuMessageId, "om_auth");
  assert.equal(r.control, "pilot_approval_unconfirmed");
  assert.deepEqual(r.refusal, { refused: "pilot_approval_unconfirmed" }, `stderr: ${child.reportable()}`);
  assert.equal(r.coreUnchangedAfterRefusal, true);
  assert.equal(r.ledgerUnchangedAfterRefusal, true);
  assert.equal(r.settlement, null);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
});

test("P8 [real handler, real concurrent write] another writer's settlement bound to the OLD same-text id lands in the window: the entry neither adopts nor overwrites it — pilot_settlement_conflict, nothing written by the entry, that record stands bound to the old id, the pinned id afterwards is a mismatch, a later Core write commits and close() releases", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "window-old");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  assert.equal(r.w1.snapshotAtCall, null, "the entry's evidence read saw no settlement");
  assert.equal(r.w1.injection, "committed", "the concurrent Core write itself commits");
  assert.deepEqual(
    { result: r.w1.result, coreWrittenByEntry: r.w1.coreWrittenByEntry },
    { result: { refused: "pilot_settlement_conflict" }, coreWrittenByEntry: false },
    `an old-id settlement in the window → ${JSON.stringify(r.w1.result)}; stderr: ${child.reportable()}`,
  );
  // The other writer's record stands exactly as it wrote it.
  assert.equal(r.w1.settlement.authorizationMessageId, r.messageIds.old);
  assert.deepEqual(r.w1.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.equal(r.ledgerUnchangedAfterW1, true);
  assert.deepEqual(r.repeatAfterConflict, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
  assert.equal(r.contextClosed, true);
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

test("C1 [pure form of A4] an old authorization (sent long before the tail existed) still authorizes: nothing binds the message to this close in time or to this tail", async (t) => {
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

test("C2 [pin semantics, coordinator requirement for acaa7da] the pinned message id is the authorization fact: the same words elsewhere (other project, other chat, other actor, a redelivery, a recovered copy) neither invalidate it nor are verified in their own right; text alone claims nothing", (t) => {
  const id = identities();
  const { state, input, message } = authorized(id);
  const close = (s, messageId = input.authorizationMessageId) =>
    reconcileRetiredOwnerTail(s, chainHistory(id), {
      ...input,
      authorizationMessageId: messageId,
      ledgerFileId: id.ledgerFileId,
    });
  const base = authorizationMessage(id).source;
  // Another project's owner says the same words: the pinned fact stands and the
  // close binds exactly the pinned id.
  const other = coreState(id);
  other.messages.push(
    message,
    {
      ...authorizationMessage(id),
      projectId: "other-project",
      source: { ...base, chatId: "oc_else", actorId: "someone", messageId: "om_else", eventId: "ev_else" },
    },
    // The anchor owner in another chat; someone else in the anchor chat.
    { ...authorizationMessage(id), source: { ...base, chatId: "oc_group", messageId: "om_group", eventId: "ev_group" } },
    { ...authorizationMessage(id), source: { ...base, actorId: "someone", messageId: "om_someone", eventId: "ev_someone" } },
  );
  const elsewhere = other.messages.slice(1);
  for (const m of elsewhere)
    assert.equal(ownerSettlementAuthorization(other, id.project, m.id), undefined, m.source.messageId);
  assert.equal(close(other).authorizationMessageId, message.id);
  // The same words twice on the anchor chat (a redelivery recorded twice): each
  // id verifies itself (pin), the close binds the id it is given, and the
  // contract's repeat cannot be ridden by the other id.
  const twice = coreState(id);
  twice.messages.push(message);
  const redelivered = { ...authorizationMessage(id), createdAt: message.createdAt + 60_000 };
  twice.messages.push(redelivered);
  assert.equal(ownerSettlementAuthorization(twice, id.project, message.id), message);
  assert.equal(ownerSettlementAuthorization(twice, id.project, redelivered.id), redelivered);
  assert.equal(close(twice, message.id).authorizationMessageId, message.id);
  assert.equal(close(twice, redelivered.id).authorizationMessageId, message.id);
  // A recovered (offline backlog) copy of the owner's message is not the fact.
  const recovered = coreState(id);
  const recoveredMessage = authorizationMessage(id, {
    source: { ...base, source: "feishu-recovered" },
  });
  recovered.messages.push(recoveredMessage);
  assert.equal(ownerSettlementAuthorization(recovered, id.project, recoveredMessage.id), undefined);
  assert.throws(() => close(recovered, recoveredMessage.id), /Retired owner tail unavailable/);
  assert.equal(recovered.ownerPilotSettlement, undefined);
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

test("E1 [pin semantics] a Core change between the evidence read and the transaction is caught on the draft: a second identical message is window noise (the pinned close still binds its id), but the pinned message's own drift refuses with nothing written", async (t) => {
  const id = identities();
  const { state, input } = authorized(id);
  const { store, file } = await storedState(t, state);
  const history = chainHistory(id);
  const close = { ...input, ledgerFileId: id.ledgerFileId };
  // Evidence read at T1 (snapshot), then the owner's second identical message
  // lands at T2 before the transaction runs: not a fact change.
  assert.ok(ownerSettlementAuthorization(store.snapshot(), id.project, input.authorizationMessageId));
  await store.transact((draft) => {
    draft.messages.push(authorizationMessage(id));
  });
  const settled = await store.transact((draft) =>
    reconcileRetiredOwnerTail(draft, history, close),
  );
  assert.equal(settled.authorizationMessageId, input.authorizationMessageId);
  // The pinned message's own drift after T1 (its status moved on): the close
  // refuses and nothing is written.
  const drifted = authorized(id);
  const driftedStore = await storedState(t, drifted.state);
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
        reconcileRetiredOwnerTail(draft, history, { ...drifted.input, ledgerFileId: id.ledgerFileId }),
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

// The real window, through the real handler: the entry's evidence read happens
// synchronously in the handler call; the concurrent Core write is enqueued
// through the composition's own Store in the same tick, so it commits before
// the entry's transaction (which the Store only enqueues after the Context
// reply). `pilot_settlement_conflict` is raised only by the in-transaction
// branch, so the code itself proves the window was real (a pre-check refusal
// would name the fact: pilot_approval_unconfirmed / pilot_settlement_mismatch).

test("W1 [real handler, real concurrent write] the pinned message drifts between the evidence read and the transaction: pilot_settlement_conflict, nothing written by the entry, the tail stays enabled; the site going stale inside the window is an ordinary refusal too; the same composition then takes an ordinary Core write, meets another writer settling with ANOTHER same-text id in the window (conflict again, that writer's record stands), and still commits a later Core write and releases on close()", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "window");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pre.siteStale, "OWNER_PILOT_SITE_STALE");
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  // W1: the drift lands in the window.
  assert.equal(r.w1.snapshotAtCall, null, "the entry's evidence read saw no settlement");
  assert.equal(r.w1.injection, "committed", "the concurrent Core write itself commits");
  assert.deepEqual(
    { result: r.w1.result, coreWrittenByEntry: r.w1.coreWrittenByEntry, settlement: r.w1.settlement },
    { result: { refused: "pilot_settlement_conflict" }, coreWrittenByEntry: false, settlement: null },
    `drift in the window → ${JSON.stringify(r.w1.result)}; stderr: ${child.reportable()}`,
  );
  assert.deepEqual(
    r.w1.activations,
    [...Array.from({ length: 5 }, () => ["blocked", "closed"]), ["enabled", "enabled"]],
  );
  assert.equal(r.ledgerUnchangedAfterW1, true);
  // The site going stale inside the window is an ordinary refusal as well:
  // nothing written, nothing sealed.
  assert.deepEqual(r.siteStaleInWindow, {
    result: { refused: "OWNER_PILOT_SITE_STALE" },
    coreUnchanged: true,
  });
  // The composition recovers: an ordinary Core write commits, then another
  // writer settles the tail in the window with the other same-text id.
  assert.equal(r.restore, "committed");
  assert.equal(r.w2.snapshotAtCall, null);
  assert.equal(r.w2.injection, "committed");
  assert.deepEqual(
    { result: r.w2.result, coreWrittenByEntry: r.w2.coreWrittenByEntry },
    { result: { refused: "pilot_settlement_conflict" }, coreWrittenByEntry: false },
    `another writer's settlement with another id in the window → ${JSON.stringify(r.w2.result)}; stderr: ${child.reportable()}`,
  );
  // The other writer's record stands exactly as it wrote it.
  assert.equal(r.w2.settlement.authorizationMessageId, r.messageIds.redelivered);
  assert.deepEqual(r.w2.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.equal(r.ledgerUnchangedAfterW2, true);
  // Afterwards: the verified id cannot ride that record, a later Core write
  // commits and the composition releases.
  assert.deepEqual(r.repeatAfterConflict, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
  assert.equal(r.contextClosed, true);
});

test("W2 [real handler, real concurrent write] another writer settles the SAME facts in the window: the entry returns that retained record, writes nothing, and the composition stays usable", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "window-same");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  assert.equal(r.w1.snapshotAtCall, null, "the entry's evidence read saw no settlement");
  assert.equal(r.w1.injection, "committed");
  assert.equal(r.w1.coreWrittenByEntry, false, "the entry wrote nothing");
  assert.equal(r.w1.result.settled?.status, "settled", `the entry answers with the retained record: ${JSON.stringify(r.w1.result)}; stderr: ${child.reportable()}`);
  // The record is the other writer's, bound to the same three facts.
  assert.deepEqual(r.w1.result.settled.settlement, r.w1.settlement);
  assert.equal(r.w1.settlement.authorizationMessageId, r.messageIds.pinned);
  assert.equal(r.w1.settlement.ledgerFileId, r.ledgerFileId);
  assert.deepEqual(r.w1.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.equal(r.ledgerUnchangedAfterW1, true);
  assert.deepEqual(r.repeat.settled?.settlement, r.w1.settlement);
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.deepEqual(r.substitute, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterRepeats, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
  assert.equal(r.contextClosed, true);
});

test("W3 [real handler, real concurrent write] the same words arrive once more in the window: window noise — the pinned close still settles and binds the pinned id, the noise message is retained untouched", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "window-noise");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.control, "pilot_predecessor_unconfirmed");
  assert.equal(r.w1.snapshotAtCall, null);
  assert.equal(r.w1.injection, "committed");
  assert.equal(r.w1.coreWrittenByEntry, true, "the entry's own settlement is its write");
  assert.deepEqual(r.w1.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ], "the noise message is retained untouched: only the tail route and the settlement differ");
  assert.equal(r.w1.result.settled?.status, "settled", `noise in the window → ${JSON.stringify(r.w1.result)}; stderr: ${child.reportable()}`);
  assert.equal(r.w1.settlement.authorizationMessageId, r.messageIds.pinned);
  assert.deepEqual(r.w1.activations, Array.from({ length: 6 }, () => ["blocked", "closed"]));
  assert.equal(r.ledgerUnchangedAfterW1, true);
  assert.equal(r.lateWrite, "committed");
  assert.equal(r.close, "released");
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
