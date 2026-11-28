// The site pin (A4): the trusted close's authorization is the one Core message
// id the site pinned — with its original Feishu message id, the anchor project,
// the owner and chat it was received on, the exact tail activation and the
// anchor's physical ledger. The entry names a project/tail/message only to
// compare; it can no more select an old same-text whole-valid copy of the words
// than a foreign one, a pin-less site cannot settle at all, and an expected
// refusal never poisons the write gate. Nothing here reaches Feishu, a model or
// production: temporary Core files, the real SQLite ledger, and the fixture
// composition with the normal Main's handlers (the real-handler cases run in a
// peer child).
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { independentLoginRenewal } from "../src/managed-owner-pilot-contract.mjs";

// =====================================================================
// A. The binding lives in the entry, compare-only, config-only
// =====================================================================

const readSource = () => readFile(new URL("../src/main.mjs", import.meta.url), "utf8");

test("A1 the site pin is a trusted composition input, and the entry compares against it before anything is read", async () => {
  const source = await readSource();
  // The pin arrives only through the trusted JS composition's config, shaped
  // and copied there; production values are wired at the site, never in source.
  assert.match(source, /"ownerPilotSettlementSite"/);
  assert.match(source, /const settlementSite = config\.ownerPilotSettlementSite === undefined \? undefined :/);
  // The entry names the three facts only to compare them against the pin.
  const uses = source
    .split("\n")
    .filter((line) => line.includes("input.authorizationMessageId"));
  assert.ok(uses.length > 0);
  for (const line of uses)
    assert.match(
      line,
      /(input\.authorizationMessageId\s*[=!]==?|[=!]==?\s*input\.authorizationMessageId)/,
      `the entry may only compare the entry's message id: ${line.trim()}`,
    );
  assert.match(source, /input\.projectId !== site\.projectId/);
  assert.match(source, /input\.activationId !== site\.activationId/);
  assert.match(source, /input\.authorizationMessageId !== site\.messageId/);
  assert.match(source, /throw preparationError\("pilot_settlement_unpinned"\)/);
  assert.match(source, /throw preparationError\("pilot_settlement_mismatch"\)/);
});

test("A2 the authorization and the settlement are built from the pin, never from the entry", async () => {
  const source = await readSource();
  assert.match(
    source,
    /ownerSettlementAuthorization\(\s*raw,\s*site\.projectId,\s*site\.messageId,?\s*\)/,
  );
  // The original Feishu message id the site pinned is part of the verification.
  assert.match(source, /authorization\.source\?\.messageId !== site\.feishuMessageId/);
  assert.match(source, /raw\.ownerPilotLedger\?\.ownerId !== site\.ownerId/);
  assert.match(source, /raw\.ownerPilotLedger\?\.chatId !== site\.chatId/);
  assert.match(source, /ledgerFileId !== site\.ledgerFileId/);
  // The draft re-checks the pinned facts by value, and the settlement record
  // binds the pinned id.
  assert.match(source, /ownerSettlementAuthorization\(state, site\.projectId, site\.messageId\)/);
  assert.match(source, /retiredOwnerTailRoute\(state, site\.activationId\)/);
  assert.match(source, /state\.ownerPilotLedger\.ownerId !== site\.ownerId/);
  assert.match(source, /state\.ownerPilotLedger\.chatId !== site\.chatId/);
  assert.match(source, /authorizationMessageId: site\.messageId/);
  assert.match(source, /midflight\.authorizationMessageId === site\.messageId/);
});

// =====================================================================
// B. The pin's shape is validated at composition construction
// =====================================================================

const minimalConfig = () => ({
  domain: "d",
  qualification: "q",
  bootstrapIssuer: "b",
  issueBootstrapProof: async () => ({}),
  connectionFactory: async () => ({}),
  ownerPilotStartupInputs: {
    sourceCommit: launch.buildSourceCommit,
    stableAdministratorInputs: true,
    independentConfigServer: "absent",
  },
});

const pin = () => ({
  projectId: "p",
  activationId: "op",
  ledgerFileId: "a".repeat(64),
  ownerId: "owner",
  chatId: "oc_dm",
  messageId: "m-1",
  feishuMessageId: "om_auth",
});

test("B1 a malformed pin makes the composition unavailable: missing key, extra key, non-string, empty, padded, proxy, or a pin without the owner startup inputs", () => {
  const malformed = [
    ["missing key", { ...pin(), messageId: undefined }],
    ["extra key", { ...pin(), extra: 1 }],
    ["non-string value", { ...pin(), activationId: 123 }],
    ["empty value", { ...pin(), ownerId: "" }],
    ["padded value", { ...pin(), chatId: " oc_dm " }],
    ["control character", { ...pin(), messageId: "m\n1" }],
    ["array value", { ...pin(), feishuMessageId: ["om_auth"] }],
  ];
  for (const [name, site] of malformed)
    assert.throws(
      () => createAtomicPlugin({}, { ...minimalConfig(), ownerPilotSettlementSite: site }),
      { code: "atomic_managed_unavailable" },
      name,
    );
  // A pin is meaningless without the owner pilot startup inputs.
  const { ownerPilotStartupInputs, ...withoutStartup } = minimalConfig();
  void ownerPilotStartupInputs;
  assert.throws(
    () => createAtomicPlugin({}, { ...withoutStartup, ownerPilotSettlementSite: pin() }),
    { code: "atomic_managed_unavailable" },
  );
  // A proxy is not a pin.
  assert.throws(
    () =>
      createAtomicPlugin(
        {},
        {
          ...minimalConfig(),
          ownerPilotSettlementSite: new Proxy({ ...pin() }, {}),
        },
      ),
    { code: "atomic_managed_unavailable" },
  );
});

// =====================================================================
// C. Real-handler evidence (fixture Main, real Context worker over the seeded
//    six-row ledger), in a peer child per case
// =====================================================================

async function closePeer(t, mode) {
  const base = await mkdtemp(join(tmpdir(), "retired-tail-pin-peer-"));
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
  p.send({ base, scenario: mode });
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

// Adapted to the expanded review peer (the 28-case suite copied verbatim from
// the parallel Opus review): the counterexample scenario is now `oldid`, which
// adds Core's fake state pin to the old same-text fact; the newer-redelivery
// self-select lives in `main` and in the review suite's own P-series.
test("C1 [A4, real handler] an old same-text whole-valid copy cannot self-select the authorization: only the site's pinned message settles, the record binds exactly it, and the decoy stays as it was", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "oldid");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true, "registered with the startup inputs and the pin");
  assert.equal(r.historyRows, 6);
  assert.equal(r.identityKept, true);
  assert.equal(r.pin.messageId, r.messageId);
  // The counterexample fact: the old copy — same account, same private chat,
  // same words, received status — verifies whole on its own. Only the pin
  // stands between it and the immutable record.
  assert.equal(r.old.verifiesWhole, true);
  assert.equal(r.old.createdAt < r.old.pinnedCreatedAt, true);
  // The entry cannot self-select it: a mismatch, nothing written.
  assert.deepEqual(r.old.attempt, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.old.settlementAfterAttempt, null);
  assert.deepEqual(r.old.tailAfterAttempt, ["enabled", "enabled"]);
  assert.equal(r.coreUnchangedAfterOld, true);
  assert.equal(r.ledgerUnchangedAfterOld, true);
  // The acceptance: the pinned id settles, the record binds exactly it — the
  // decoy neither replaced it nor was consumed.
  assert.equal(
    r.result.refused,
    undefined,
    `the pinned close must settle; it refused with ${JSON.stringify(r.result.refused)}; stderr: ${child.reportable()}`,
  );
  assert.equal(r.result.settled.status, "settled");
  assert.deepEqual(r.result.settled.settlement, r.settlement);
  assert.equal(r.settlement.approvalId, independentLoginRenewal);
  assert.equal(r.settlement.authorizationMessageId, r.messageId, "the settlement names the pinned message id");
  assert.equal(r.settlement.authorizationMessageId, r.pin.messageId);
  assert.notEqual(r.settlement.authorizationMessageId, r.messageIds.old);
  assert.deepEqual(r.changedPaths, [
    "/managedRuntimeRoutes/activations/5/code",
    "/managedRuntimeRoutes/activations/5/state",
    "/ownerPilotSettlement (added)",
  ]);
  assert.deepEqual(
    r.activations,
    Array.from({ length: 6 }, () => ["blocked", "closed"]),
  );
  assert.equal(r.coreUnchangedAfterMain, false);
  assert.equal(r.ledgerUnchangedAfterMain, true, "the close writes Core only");
  // After the close: the pinned repeat re-settles the retained record, the
  // old id is refused, and the expected refusals never poison the write gate.
  assert.equal(r.repeat.settled.status, "settled");
  assert.deepEqual(r.repeat.settled.settlement, r.settlement);
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.deepEqual(r.thenOld, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterThenOld, true);
  assert.equal(r.decoyUntouched, true, "the decoy copy stays received and whole");
  assert.equal(r.statePinUntouched, true, "the fake pin inside Core state is neither used nor removed");
  assert.equal(r.ledgerUnchangedAfterRepeats, true);
  assert.deepEqual(
    { lateWrite: r.lateWrite, close: r.close },
    { lateWrite: "committed", close: "released" },
    `after the pinned close: an unrelated Core write → ${r.lateWrite}, close() → ${JSON.stringify(r.close)}; stderr: ${child.reportable()}`,
  );
});

test("C2 [real handler] a site without a pin cannot settle at all: the entry refuses unpinned with nothing written and the composition still releases", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "unpinned");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true);
  assert.equal(r.historyRows, 6);
  assert.deepEqual(r.refusal, { refused: "pilot_settlement_unpinned" });
  assert.deepEqual(r.refusalRepeat, { refused: "pilot_settlement_unpinned" });
  assert.equal(r.coreUnchangedAfterRefusal, true);
  assert.equal(r.ledgerUnchangedAfterRefusal, true);
  assert.equal(r.settlement, null);
  assert.equal(r.lateWrite, "committed", "an expected refusal never poisons the write gate");
  assert.equal(r.close, "released");
  assert.equal(r.contextClosed, true);
});

test("C3 [P2 re-close, real handler] the P2-shaped site — the P1 pin and the managed Claude routing together — re-closes idempotently: the same three ids return the preserved settled record zero-write and a different id is a mismatch", { timeout: 180000 }, async (t) => {
  const child = await closePeer(t, "p2re");
  const r = await child.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.handlerRegistered, true, "the composition accepted the pin and the routing together");
  assert.equal(r.historyRows, 6);
  // The P2 site carries both keys, and the panel names the anchor as the
  // routing's project.
  assert.equal(r.panelRouting, r.pin.projectId);
  // Core arrives already settled (P1's close): the record durable, the tail
  // closed.
  assert.deepEqual(r.presetTail, ["blocked", "closed"]);
  // The close with the same three ids: the already-settled branch returns the
  // preserved record — and writes nothing.
  assert.equal(r.result.refused, undefined, JSON.stringify(r.result));
  assert.equal(r.result.settled.status, "settled");
  assert.deepEqual(r.result.settled.settlement, r.presetSettlement);
  assert.equal(r.coreUnchangedAfterMain, true);
  // Zero-write here means: changedPaths [] comes from Core state.json BYTE
  // equality (the deep diff is only computed when the bytes differ), and the
  // ledger check is a whole-ledger CONTENT digest — sha256 over every row of
  // every table via a read-only open — not file bytes or mtime.
  assert.deepEqual(r.changedPaths, []);
  assert.deepEqual(
    r.activations,
    Array.from({ length: 6 }, () => ["blocked", "closed"]),
  );
  // The repeat is the same preserved record; a different id is a mismatch;
  // both zero-write.
  assert.equal(r.repeat.settled.status, "settled");
  assert.deepEqual(r.repeat.settled.settlement, r.presetSettlement);
  assert.equal(r.coreUnchangedAfterRepeat, true);
  assert.deepEqual(r.otherId, { refused: "pilot_settlement_mismatch" });
  assert.equal(r.coreUnchangedAfterOtherId, true);
  assert.equal(
    r.ledgerUnchangedAfterRepeats,
    true,
    "the ledger's logical content (all tables, all rows) is never touched",
  );
  // The preserved repeat and the expected refusal never poison the write gate.
  assert.deepEqual(
    { lateWrite: r.lateWrite, close: r.close },
    { lateWrite: "committed", close: "released" },
    `after the P2 re-close: an unrelated Core write → ${r.lateWrite}, close() → ${JSON.stringify(r.close)}`,
  );
});
