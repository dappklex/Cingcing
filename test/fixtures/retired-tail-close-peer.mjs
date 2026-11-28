// Real-handler peer of test/retired-owner-tail-close-review.test.mjs and
// test/retired-owner-tail-close-site-pin.test.mjs: the fixture Main with the
// normal `close-owner-pilot` handler over a real Context worker and the seeded
// six-row SQLite chain. Runs in a child because a refused Core transaction
// inside the atomic composition retains it (its workers never release on their
// own); the parent reads the evidence, then kills this peer.
//
// mode "review" (default): the whole trusted close against the acceptance.
// mode "pin": the site pins the one verified authorization; the entry cannot
//   self-select an old same-text whole-valid copy of the words (A4).
// mode "unpinned": no site pin — the close cannot settle at all.
import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createAtomicPlugin } from "../../src/main.mjs";
import { ConversationStore, fileIdentity } from "../../src/conversation-store.mjs";
import { inspectRetiredTail } from "../../src/owner-pilot-successor-ledger.mjs";
import {
  claimContextAuthorityService,
  startContextProcess,
} from "../../src/context-process.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { fixture } from "./plugin-atomic-fixture.mjs";
import {
  authorizationMessage,
  coreState,
  identities,
  ledgerDigest,
  legacyOperationId,
  outcome,
  ownerSettlementAuthorization,
  randomUUID,
  retiredOwnerTailRoute,
  seedChain,
} from "./retired-tail-close-helpers.mjs";

async function run({ base, mode = "review" }) {
  const evidence = { ok: true, stage: "seed", mode };
  let plugin, actualService, f;
  const refuse = (error) => error.code ?? error.message;
  try {
    f = await fixture(null, { base });
    await f.seed();
    const root = f.domain.actualRoot;
    const id = identities({
      project: "p",
      owner: "FAKE-OWNER",
      app: "FAKE-APP",
      chat: "oc_dm",
      bindingRevision: 0,
      workspace: join(base, "workspace"),
    });
    // (1) The physical chain in the very file the Context worker will open.
    const ledgerFile = join(root, "conversations.sqlite");
    new ConversationStore(ledgerFile).close();
    const seed = new DatabaseSync(ledgerFile);
    seedChain(seed, id);
    seed.close();
    id.ledgerFileId = fileIdentity(lstatSync(ledgerFile, { bigint: true }));
    const reader = new DatabaseSync(ledgerFile, { readOnly: true });
    const history = inspectRetiredTail(reader, id.project).history;
    reader.close();
    evidence.historyRows = history.length;
    // (2) Core state as a previous composition left it on disk: five closed
    // rows, the enabled tail, the anchor bound to the physical ledger, the
    // owner's pinned authorization as the Feishu intake recorded it, and a
    // redelivered copy of the same words that must not substitute it.
    const file = join(root, "state.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    const { projects, ...pilot } = coreState(id, {
      evidence: history.map((row) => row.evidence),
    });
    void projects; // the fixture's own project row stays
    Object.assign(state, pilot);
    const message = authorizationMessage(id, {
      target: {
        id: "owner",
        terminalHandle: "t",
        worktreeId: "w",
        workspacePath: join(base, "workspace"),
        harness: "codex",
      },
    });
    const redelivered = {
      ...message,
      id: randomUUID(),
      createdAt: message.createdAt + 1,
    };
    state.messages.push(message, redelivered);
    await writeFile(file, JSON.stringify(state), { mode: 0o600 });
    evidence.stage = "startup";
    const site = { current: true };
    let sends = 0;
    // The site's pin: the one Core message id verified on site, its original
    // Feishu message id, the anchor project, the owner and chat it was
    // received on, the exact tail activation and the anchor's physical ledger.
    const pin = {
      projectId: id.project,
      activationId: state.ownerIndependentLoginRenewal.operationId,
      ledgerFileId: id.ledgerFileId,
      ownerId: id.owner,
      chatId: id.chat,
      messageId: message.id,
      feishuMessageId: message.source.messageId,
    };
    evidence.pin = mode === "unpinned" ? null : pin;
    plugin = createAtomicPlugin(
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
        ...(mode === "unpinned" ? {} : { ownerPilotSettlementSite: pin }),
      },
      {
        native: null,
        contextFactory: async (args) => {
          actualService = await startContextProcess(args);
          return actualService;
        },
        orca: {
          async workspaces() {
            return [];
          },
          async send() {
            sends++;
            return { status: "input_accepted" };
          },
        },
      },
    );
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    // (3) The original Context worker over the seeded ledger, as production
    // runs it.
    await f.handlers.get("context-service")({
      nodeExecutable: process.execPath,
      projectIds: ["p"],
    });
    evidence.stage = "handler";
    evidence.identityKept =
      fileIdentity(lstatSync(ledgerFile, { bigint: true })) === id.ledgerFileId;
    evidence.ledgerFileId = id.ledgerFileId;
    evidence.messageId = message.id;
    evidence.handlerRegistered = typeof f.handlers.get("close-owner-pilot") === "function";
    const call = (overrides = {}) =>
      f.handlers
        .get("close-owner-pilot")({
          projectId: id.project,
          activationId: state.ownerIndependentLoginRenewal.operationId,
          authorizationMessageId: message.id,
          ...overrides,
        })
        .then(
          (value) => ({ settled: value }),
          (error) => ({ refused: refuse(error) }),
        );
    const readState = async () => JSON.parse(await readFile(file, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const coreBefore = await readFile(file, "utf8");
    const ledgerBefore = ledgerDigest(ledgerFile);
    if (mode === "unpinned") {
      // A site without a pin cannot settle: even the entry naming exactly the
      // shape the site would pin is refused, and nothing at all is written.
      evidence.unpinned = await call();
      evidence.coreUnchangedAfterUnpinned =
        (await readFile(file, "utf8")) === coreBefore;
      evidence.ledgerUnchangedAfterUnpinned =
        ledgerDigest(ledgerFile) === ledgerBefore;
    } else if (mode === "pin") {
      // A4: the entry cannot self-select the authorization. The redelivered
      // copy is a whole-valid same-text message from the same account on the
      // same private chat — on its own it would verify whole; only the pin
      // stands between it and the immutable record.
      evidence.decoyVerifiesWhole = Boolean(
        ownerSettlementAuthorization(
          instance.store.snapshot(),
          id.project,
          redelivered.id,
        ),
      );
      evidence.selfSelect = await call({ authorizationMessageId: redelivered.id });
      evidence.unknownSelfSelect = await call({
        authorizationMessageId: randomUUID(),
      });
      evidence.staleTail = await call({ activationId: legacyOperationId(4) });
      evidence.foreignProject = await call({ projectId: "other-project" });
      evidence.coreUnchangedAfterSelfSelect =
        (await readFile(file, "utf8")) === coreBefore;
      evidence.ledgerUnchangedAfterSelfSelect =
        ledgerDigest(ledgerFile) === ledgerBefore;
      // The acceptance: only the pinned id settles, and the record binds
      // exactly it — the newer copy of the same words cannot replace it.
      evidence.result = await call();
      const after = await readState();
      evidence.coreUnchangedAfterMain = (await readFile(file, "utf8")) === coreBefore;
      evidence.ledgerUnchangedAfterMain = ledgerDigest(ledgerFile) === ledgerBefore;
      evidence.settlement = after.ownerPilotSettlement ?? null;
      evidence.activations = after.managedRuntimeRoutes.activations.map((r) => [
        r.state,
        r.code,
      ]);
      evidence.decoyUntouched = after.messages.some(
        (m) =>
          m.id === redelivered.id &&
          m.text === message.text &&
          m.status === "received" &&
          m.source.messageId === redelivered.source.messageId,
      );
      evidence.pinnedBinding =
        after.ownerPilotSettlement?.authorizationMessageId === pin.messageId;
      // After the close: the idempotent repeat with the pinned id, the
      // substituted id refused, an unrelated Core write through the
      // composition — an expected refusal never poisons the write gate.
      evidence.repeat = await call();
      evidence.substituteAfter = await call({
        authorizationMessageId: redelivered.id,
      });
      evidence.lateWrite = await (async () => {
        await instance.store.transact((s) => {
          s.settings.dailyBudget = 733;
        });
      })().then(
        () => "committed",
        refuse,
      );
    } else {
      // Pre-check refusals that precede the entry's Core transaction.
      const input = {
        projectId: id.project,
        activationId: state.ownerIndependentLoginRenewal.operationId,
        authorizationMessageId: message.id,
      };
      const attempt = (overrides) =>
        f.handlers.get("close-owner-pilot")({ ...input, ...overrides });
      evidence.pre = {
        otherProject: await outcome(attempt({ projectId: "other-project" })),
        staleActivation: await outcome(attempt({ activationId: legacyOperationId(4) })),
        unknownMessage: await outcome(attempt({ authorizationMessageId: randomUUID() })),
        extraKey: await outcome(attempt({ extra: 1 })),
      };
      site.current = false;
      evidence.pre.siteStale = await outcome(attempt({}));
      site.current = true;
      evidence.coreUnchangedAfterPre = (await readFile(file, "utf8")) === coreBefore;
      evidence.ledgerUnchangedAfterPre = ledgerDigest(ledgerFile) === ledgerBefore;
      // Differential control: with only the physical evidence broken (one exit
      // receipt missing), the same call refuses at the Context read — proving
      // every step before the Core transaction (service, snapshot, pin,
      // authorization, ledger identity, Context read) was reached and passed
      // for the valid call.
      const setExit = (value) => {
        const writer = new DatabaseSync(ledgerFile);
        writer
          .prepare("UPDATE managed_processes SET exit_receipt=? WHERE launch='l5' AND role='probe'")
          .run(value);
        writer.close();
      };
      setExit(null);
      evidence.control = await outcome(attempt({}));
      setExit("receipt:exit-b-5");
      evidence.ledgerHealed = ledgerDigest(ledgerFile) === ledgerBefore;
      evidence.coreUnchangedAfterControl = (await readFile(file, "utf8")) === coreBefore;
      // The entry's own sequence, measured on this composition without refusing:
      // the evidence from one snapshot, re-read on a transaction's draft. The
      // transaction returns the comparison instead of throwing, so nothing is
      // consumed and the draft is committed unchanged.
      const snapshot = instance.store.snapshot();
      const route = retiredOwnerTailRoute(snapshot, input.activationId);
      const authorization = ownerSettlementAuthorization(
        snapshot,
        input.projectId,
        input.authorizationMessageId,
      );
      evidence.draftComparison = await instance.store.transact((draft) => ({
        found: Boolean(
          retiredOwnerTailRoute(draft, input.activationId) &&
          ownerSettlementAuthorization(draft, input.projectId, input.authorizationMessageId),
        ),
        routeSameObject: retiredOwnerTailRoute(draft, input.activationId) === route,
        authorizationSameObject:
          ownerSettlementAuthorization(draft, input.projectId, input.authorizationMessageId) ===
          authorization,
        routeSameValue: isDeepStrictEqual(retiredOwnerTailRoute(draft, input.activationId), route),
        authorizationSameValue: isDeepStrictEqual(
          ownerSettlementAuthorization(draft, input.projectId, input.authorizationMessageId),
          authorization,
        ),
      }));
      evidence.coreUnchangedAfterDraftComparison = (await readFile(file, "utf8")) === coreBefore;
      // (4) The acceptance: the trusted close lands in place.
      evidence.result = await attempt({}).then(
        (value) => ({ settled: value }),
        (error) => ({ refused: refuse(error) }),
      );
      evidence.coreUnchangedAfterMain = (await readFile(file, "utf8")) === coreBefore;
      evidence.ledgerUnchangedAfterMain = ledgerDigest(ledgerFile) === ledgerBefore;
      const after = await readState();
      evidence.settlement = after.ownerPilotSettlement ?? null;
      evidence.activations = after.managedRuntimeRoutes.activations.map((r) => [
        r.state,
        r.code,
      ]);
      evidence.settledAt = after.ownerPilotSettlement?.settledAt ?? null;
      evidence.sends = sends;
      evidence.models = f.counts.models;
      // (5) After the close: the idempotent repeat with the pinned id, a
      // substitution attempt with the redelivered copy's id, an unrelated Core
      // write through the composition, and the composition's own close.
      evidence.repeat = await attempt({}).then(
        (value) => ({ settled: value }),
        (error) => ({ refused: refuse(error) }),
      );
      evidence.substitute = await attempt({ authorizationMessageId: redelivered.id }).then(
        (value) => ({ settled: value }),
        (error) => ({ refused: refuse(error) }),
      );
      evidence.foreignProject = await attempt({ projectId: "other-project" }).then(
        (value) => ({ settled: value }),
        (error) => ({ refused: refuse(error) }),
      );
      // The facade refuses synchronously once its write gate has failed, so the
      // write runs inside an async function to capture either form.
      evidence.lateWrite = await (async () => {
        await instance.store.transact((s) => {
          s.settings.dailyBudget = 733;
        });
      })().then(
        () => "committed",
        refuse,
      );
    }
    evidence.stage = "close";
    evidence.close = await plugin.close().then(
      () => "released",
      (error) => ({ retained: refuse(error) }),
    );
    f.handle = null;
    // Close ONLY the captured context fixture resource and join its genuine
    // acknowledged ChildProcess-close proof; a retained composition keeps its
    // listeners until this peer dies.
    evidence.contextClosed = await actualService
      .close()
      .then(async () => {
        await claimContextAuthorityService(actualService).physical;
        return true;
      })
      .catch(refuse);
    evidence.stage = "done";
  } catch (error) {
    evidence.ok = false;
    evidence.code = refuse(error);
    evidence.message = String(error?.message ?? error);
  }
  return evidence;
}

process.once("message", (m) =>
  run(m).then(
    (r) => process.send(r),
    (error) =>
      process.send({ ok: false, code: "fixture_failed", message: String(error?.message ?? error) }),
  ),
);
