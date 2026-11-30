// Real-handler peer of test/retired-owner-tail-close-review.test.mjs: the
// fixture Main with the normal `close-owner-pilot` handler over a real Context
// worker and the seeded six-row SQLite chain. Runs in a child because a refused
// Core transaction inside the atomic composition can retain it (its workers
// never release on their own); the parent reads the evidence, then kills this
// peer.
//
// Scenarios (message.scenario), each on its own composition. The trusted
// site's pin (7a78578 `ownerPilotSettlementSite`, a composition config input)
// names the verified message; every scenario varies exactly one thing around
// it:
//   main         the trusted close settles; the same words elsewhere (another
//                chat, another actor, another project, a newer redelivery) are
//                not the authorization; after the close every pre-existing
//                record is unchanged, the repeat is the retained record,
//                substituted ids are refused.
//   unique       the first review's composition (the verified message and
//                nothing else): red-control anchor for the 7aedfad A1 chain.
//   oldid        the A4 counterexample: an OLD whole-valid same-text message (a
//                week before the verified one) is in Core, and Core also
//                carries a fake pin naming it. The old id must be refused; the
//                verified id settles and is idempotent; the old id afterwards
//                is refused; the decoy stays as it was.
//   window       a REAL concurrent Core write lands between the entry's evidence
//                read and its transaction (enqueued in the same tick as the
//                handler call, before the Context reply): the pinned message
//                drifts → conflict; another writer settles with another
//                same-text id → conflict. The entry writes nothing and the
//                composition stays usable.
//   window-same  another writer settles the SAME facts in the window → the
//                entry returns that retained record and writes nothing.
//   window-noise the same words arrive once more in the window → window noise:
//                the pinned close still settles and binds the pinned id.
//   window-old   another writer's settlement bound to the OLD id lands in the
//                window → conflict (neither adopted nor overwritten), that
//                record stands, the pinned id afterwards is a mismatch.
//   unpinned     no site pin → the close cannot settle at all.
//   statepin     no site pin, but Core carries a fake pin naming the old id →
//                still unpinned: Core state cannot supply the trust fields.
//   pinledger    the pin names another physical ledger than the one the trusted
//                Context worker opened → refused.
//   otherledger  the ledger file was replaced (a copy, another inode) and Core's
//                anchor was re-pointed to it; the pin still names the original
//                physical ledger → refused (Core's record alone cannot present
//                another physical ledger).
//   mutate       the pin object is mutated after the composition was created →
//                the entry still compares against what was pinned at creation.
//   feishudrift  the pinned Core message's original Feishu message id was
//                changed on disk; the pin keeps the verified one → refused.
//   p2re         the P2 re-close: the composition carries the P2 site shape —
//                the P1 pin AND the managed Claude routing derived alongside
//                it — and Core arrives already settled (P1's close committed
//                the record and closed the tail). The close with the same
//                three ids returns the preserved settled record and writes
//                nothing; a different id is a mismatch.
//
// redNoPin (message flag, red control only): omit the config pin on a tree
// that has no such config key (acaa7da), so the same scenarios show the
// pre-fix behaviour. Never used by the acceptance expectations.
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, lstatSync, renameSync } from "node:fs";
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
import {
  handoverDigest,
  projectActivations,
} from "../../src/managed-owner-pilot-handover.mjs";
import { fixture } from "./plugin-atomic-fixture.mjs";
import {
  authorizationMessage,
  coreState,
  identities,
  legacyOperationId,
  ledgerDigest,
  outcome,
  ownerSettlementAuthorization,
  randomUUID,
  reconcileRetiredOwnerTail,
  seedChain,
} from "./retired-tail-close-helpers.mjs";

// Every path at which two JSON states differ (deep, arrays by index).
function diffPaths(a, b, path = "", out = []) {
  if (isDeepStrictEqual(a, b)) return out;
  if (
    a && b && typeof a === "object" && typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b)
  ) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(key in a)) out.push(`${path}/${key} (added)`);
      else if (!(key in b)) out.push(`${path}/${key} (removed)`);
      else diffPaths(a[key], b[key], `${path}/${key}`, out);
    }
    return out;
  }
  out.push(path || "/");
  return out;
}

const refuse = (error) => error.code ?? error.message;
const settle = (promise) =>
  promise.then(
    (value) => ({ settled: value }),
    (error) => ({ refused: refuse(error) }),
  );

// Scenario families.
const SETTLES = new Set(["main", "unique", "oldid", "mutate", "p2re"]);
const WINDOWS = new Set(["window", "window-same", "window-noise", "window-old"]);
// The pin is absent from the composition config.
const NO_PIN = new Set(["unpinned", "statepin"]);
// The scenario's own call is refused and nothing is written.
const REFUSES = new Set(["unpinned", "statepin", "pinledger", "otherledger", "feishudrift"]);

async function run({ base, scenario = "main", redNoPin = false }) {
  const evidence = { ok: true, stage: "seed", scenario };
  let plugin, actualService, f;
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
    // otherledger: another physical file (a copy: same bytes, another inode)
    // now sits at the path BEFORE the trusted Context worker opens it, and
    // Core's anchor (below) is re-pointed to it. The site's pin keeps the
    // original physical identity.
    let anchorIdentity = id.ledgerFileId;
    if (scenario === "otherledger") {
      copyFileSync(ledgerFile, `${ledgerFile}.copy`);
      renameSync(`${ledgerFile}.copy`, ledgerFile);
      anchorIdentity = fileIdentity(lstatSync(ledgerFile, { bigint: true }));
      evidence.ledgerReplaced = anchorIdentity !== id.ledgerFileId;
    }
    const reader = new DatabaseSync(ledgerFile, { readOnly: true });
    const history = inspectRetiredTail(reader, id.project).history;
    reader.close();
    evidence.historyRows = history.length;
    // (2) Core state as a previous composition left it on disk: five closed
    // rows, the enabled tail, the anchor bound to the physical ledger, and the
    // owner's authorization as the Feishu intake recorded it — plus, per
    // scenario, the same words elsewhere (they are not the fact).
    const file = join(root, "state.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    const { projects, ...pilot } = coreState(id, {
      evidence: history.map((row) => row.evidence),
    });
    void projects; // the fixture's own project row stays
    Object.assign(state, pilot);
    const target = {
      id: "owner",
      terminalHandle: "t",
      worktreeId: "w",
      workspacePath: join(base, "workspace"),
      harness: "codex",
    };
    const pinnedAt = 1795792000000; // the verified 19:47 message
    const words = (createdAt, source) =>
      authorizationMessage(id, {
        target,
        createdAt,
        source: { ...authorizationMessage(id).source, ...source },
      });
    const messages = {
      // The verified one (feishudrift: its original Feishu message id was
      // changed on disk; the site pinned om_auth).
      pinned: words(pinnedAt, {
        messageId: scenario === "feishudrift" ? "om_drifted" : "om_auth",
        eventId: "ev_auth",
      }),
      // The anchor owner in another chat.
      otherChat: words(pinnedAt - 2000, { messageId: "om_other_chat", eventId: "ev_other_chat", chatId: "oc_group" }),
      // Someone else in the anchor chat.
      otherActor: words(pinnedAt - 3000, { messageId: "om_other_actor", eventId: "ev_other_actor", actorId: "someone" }),
      // Another project's owner says the same words.
      otherProject: {
        ...words(pinnedAt - 1000, { messageId: "om_other_project", eventId: "ev_other_project", chatId: "oc_else", actorId: "someone" }),
        projectId: "other-project",
      },
      // A redelivery recorded a minute after the verified one.
      redelivered: words(pinnedAt + 60_000, { messageId: "om_again", eventId: "ev_again" }),
      // The same words a week BEFORE the verified one.
      old: words(pinnedAt - 7 * 86_400_000, { messageId: "om_old", eventId: "ev_old" }),
    };
    const full = ["otherChat", "otherActor", "otherProject", "redelivered", "pinned"];
    const cast = {
      main: full,
      // The first review's composition: the verified message and nothing else.
      unique: ["pinned"],
      window: ["pinned", "redelivered"],
      "window-same": ["pinned", "redelivered"],
      "window-noise": ["pinned", "redelivered"],
      oldid: ["old", "pinned"],
      "window-old": ["old", "pinned"],
      p2re: ["pinned"],
    }[scenario] ?? full;
    state.messages.push(...cast.map((name) => messages[name]));
    // The trusted site's pin: the one Core message id verified on site, its
    // original Feishu message id, the anchor project, the owner and chat it
    // was received on, the exact tail activation and the anchor's physical
    // ledger (the original one, whatever the scenario does to the file).
    const pin = {
      projectId: id.project,
      activationId: state.ownerIndependentLoginRenewal.operationId,
      ledgerFileId: id.ledgerFileId,
      ownerId: id.owner,
      chatId: id.chat,
      messageId: messages.pinned.id,
      feishuMessageId: "om_auth",
    };
    evidence.pin = { ...pin };
    // oldid / statepin: a fake pin inside Core state, naming the OLD message.
    if (scenario === "oldid" || scenario === "statepin") {
      state.ownerPilotSettlementSite = {
        ...pin,
        messageId: messages.old.id,
        feishuMessageId: "om_old",
      };
      evidence.statePinSeeded = true;
    }
    if (scenario === "otherledger") pilot.ownerPilotLedger.ledgerFileId = anchorIdentity;
    // p2re: Core arrives already settled — P1's close committed the record and
    // closed the tail — and the composition carries the P2 site shape: the P1
    // pin AND the managed Claude routing derived alongside it (the projects
    // entry the proposal would carry, with the same two digests).
    let routing;
    if (scenario === "p2re") {
      reconcileRetiredOwnerTail(state, history, {
        projectId: id.project,
        activationId: pin.activationId,
        authorizationMessageId: messages.pinned.id,
        ledgerFileId: id.ledgerFileId,
      });
      evidence.presetSettlement = state.ownerPilotSettlement;
      const presetTail = state.managedRuntimeRoutes.activations.at(-1);
      evidence.presetTail = [presetTail.state, presetTail.code];
      routing = {
        projects: [
          {
            projectId: id.project,
            ownerId: id.owner,
            appId: id.app,
            chatId: id.chat,
            handoff: {
              version: 1,
              anchorDigest: handoverDigest(state.ownerPilotLedger),
              activationsDigest: handoverDigest(projectActivations(state, id.project)),
            },
          },
        ],
        profile: {
          id: "claude-fixture",
          provider: "claude",
          mode: "fixture",
          executable: process.execPath,
          model: "m",
          contractVersion: "claude-dm-v1",
          contract: "c",
          endpoint: "http://127.0.0.1:9",
        },
      };
    }
    await writeFile(file, JSON.stringify(state), { mode: 0o600 });
    evidence.messageIds = Object.fromEntries(
      Object.entries(messages).map(([name, m]) => [name, m.id]),
    );
    evidence.pinnedFeishuId = messages.pinned.source.messageId;
    evidence.stage = "startup";
    const site = { current: true };
    let sends = 0;
    const configPin =
      NO_PIN.has(scenario) || redNoPin
        ? undefined
        : scenario === "pinledger"
          ? { ...pin, ledgerFileId: "f".repeat(64) }
          : pin;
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
        ...(configPin ? { ownerPilotSettlementSite: configPin } : {}),
        ...(routing ? { managedClaudeRouting: routing } : {}),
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
    // mutate: the caller's pin object changes after the composition was built.
    if (scenario === "mutate") {
      pin.messageId = messages.old.id;
      pin.feishuMessageId = "om_old";
      pin.ownerId = "someone";
      evidence.pinMutatedAfterCreation = { ...pin };
    }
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
      fileIdentity(lstatSync(ledgerFile, { bigint: true })) === anchorIdentity;
    evidence.anchorIdentity = anchorIdentity;
    evidence.contextIdentity = claimContextAuthorityService(actualService).ledgerFileId;
    evidence.ledgerFileId = id.ledgerFileId;
    evidence.messageId = messages.pinned.id;
    const call = (input) => f.handlers.get("close-owner-pilot")(input);
    const input = {
      projectId: id.project,
      activationId: state.ownerIndependentLoginRenewal.operationId,
      authorizationMessageId: messages.pinned.id,
    };
    const oldInput = { ...input, authorizationMessageId: messages.old.id };
    const newerInput = { ...input, authorizationMessageId: messages.redelivered.id };
    evidence.handlerRegistered = typeof f.handlers.get("close-owner-pilot") === "function";
    if (scenario === "p2re") {
      // The site carries both keys: the panel names the anchor project as the
      // routing's project, proving the composition accepted pin + routing
      // together.
      const panel = await f.handlers.get("snapshot")({ projectId: id.project });
      evidence.panelRouting = panel?.ownerPilotClaudeRouting?.projectId ?? null;
    }
    const readState = async () => JSON.parse(await readFile(file, "utf8"));
    const readBytes = () => readFile(file, "utf8");
    const tailOf = (s) => {
      const r = s.managedRuntimeRoutes.activations[5];
      return [r.state, r.code];
    };
    // The composition's own Store: the concurrent writes go through the same
    // queue as the entry's transaction. The facade refuses synchronously once
    // its write gate has failed, so each write runs inside an async function.
    const coreWrite = async (fn) => {
      try {
        await instance.store.transact(fn);
        return "committed";
      } catch (error) {
        return { refused: refuse(error) };
      }
    };
    await new Promise((resolve) => setTimeout(resolve, 500));
    const coreBefore = await readBytes();
    const ledgerBefore = ledgerDigest(ledgerFile);
    // Naming the two zero-write measures precisely: coreUnchanged* is Core
    // state.json BYTE equality (readBytes; the deep diff behind changedPaths
    // is only computed when the bytes differ), and ledgerUnchanged* is a
    // whole-ledger CONTENT digest — sha256 over every row of every table via
    // a read-only open (ledgerDigest) — not file bytes or mtime.
    // Pre-check refusals that precede the entry's Core transaction. The last
    // four try to carry the trust fields themselves: a pin field, a whole pin
    // object (naming the old message), an accessor in place of the message id,
    // and a prototype-borne owner.
    const getterInput = { projectId: input.projectId, activationId: input.activationId };
    Object.defineProperty(getterInput, "authorizationMessageId", {
      enumerable: true,
      get: () => messages.old.id,
    });
    evidence.pre = {
      otherProject: await outcome(call({ ...input, projectId: "other-project" })),
      staleActivation: await outcome(call({ ...input, activationId: legacyOperationId(4) })),
      unknownMessage: await outcome(call({ ...input, authorizationMessageId: randomUUID() })),
      extraKey: await outcome(call({ ...input, extra: 1 })),
      pinField: await outcome(call({ ...input, feishuMessageId: "om_old" })),
      pinObject: await outcome(call({ ...input, ownerPilotSettlementSite: { ...pin, messageId: messages.old.id, feishuMessageId: "om_old" } })),
      getterId: await outcome(call(getterInput)),
      protoInput: await outcome(call(Object.assign(Object.create({ ownerId: "someone" }), input))),
    };
    if (scenario === "main" || scenario === "oldid")
      evidence.pre.newer = await outcome(call(newerInput));
    if (scenario === "oldid") evidence.pre.oldId = await outcome(call(oldInput));
    if (scenario === "main") {
      // The same words from another chat, another actor or another project,
      // each named by its own id: none of them is the authorization.
      evidence.pre.otherChat = await outcome(call({ ...input, authorizationMessageId: messages.otherChat.id }));
      evidence.pre.otherActor = await outcome(call({ ...input, authorizationMessageId: messages.otherActor.id }));
      evidence.pre.otherProjectWords = await outcome(call({ ...input, authorizationMessageId: messages.otherProject.id }));
    }
    site.current = false;
    evidence.pre.siteStale = await outcome(call(input));
    site.current = true;
    evidence.coreUnchangedAfterPre = (await readBytes()) === coreBefore;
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
    evidence.control = await outcome(call(input));
    setExit("receipt:exit-b-5");
    evidence.ledgerHealed = ledgerDigest(ledgerFile) === ledgerBefore;
    evidence.coreUnchangedAfterControl = (await readBytes()) === coreBefore;

    if (SETTLES.has(scenario)) {
      // (4) The acceptance: the trusted close lands in place. Everything that
      // existed before is compared record by record afterwards.
      const before = await readState();
      if (scenario === "oldid") {
        // The counterexample fact: the old same-text message verifies whole
        // on its own; only the site's pin stands between it and the record.
        evidence.old = {
          createdAt: messages.old.createdAt,
          pinnedCreatedAt: messages.pinned.createdAt,
          verifiesWhole: Boolean(
            ownerSettlementAuthorization(instance.store.snapshot(), id.project, messages.old.id),
          ),
          attempt: await settle(call(oldInput)),
        };
        const afterOld = await readState();
        evidence.old.settlementAfterAttempt = afterOld.ownerPilotSettlement ?? null;
        evidence.old.tailAfterAttempt = tailOf(afterOld);
        evidence.coreUnchangedAfterOld = (await readBytes()) === coreBefore;
        evidence.ledgerUnchangedAfterOld = ledgerDigest(ledgerFile) === ledgerBefore;
      }
      evidence.result = await settle(call(input));
      const after = await readState();
      const bytesAfterMain = await readBytes();
      evidence.coreUnchangedAfterMain = bytesAfterMain === coreBefore;
      evidence.ledgerUnchangedAfterMain = ledgerDigest(ledgerFile) === ledgerBefore;
      evidence.changedPaths = evidence.coreUnchangedAfterMain
        ? []
        : diffPaths(before, after).sort();
      evidence.settlement = after.ownerPilotSettlement ?? null;
      evidence.activations = after.managedRuntimeRoutes.activations.map((r) => [
        r.state,
        r.code,
      ]);
      evidence.sends = sends;
      evidence.models = f.counts.models;
      // (5) After the close: the repeat; for the trusted close also a
      // substituted (newer) id, another generation and another project; for
      // the old-id scenarios the old id afterwards. Then an unrelated Core
      // write through the composition, and the composition's own close.
      evidence.repeat = await settle(call(input));
      evidence.coreUnchangedAfterRepeat = (await readBytes()) === bytesAfterMain;
      if (scenario === "main") {
        evidence.substitute = await settle(call(newerInput));
        evidence.otherGeneration = await settle(call({ ...input, activationId: legacyOperationId(4) }));
        evidence.foreignProject = await settle(call({ ...input, projectId: "other-project" }));
        evidence.coreUnchangedAfterRepeats = (await readBytes()) === bytesAfterMain;
      } else if (scenario === "oldid" || scenario === "mutate") {
        evidence.thenOld = await settle(call(oldInput));
        evidence.coreUnchangedAfterThenOld = (await readBytes()) === bytesAfterMain;
      } else if (scenario === "p2re") {
        // A different id cannot ride the preserved record.
        evidence.otherId = await settle(
          call({ ...input, authorizationMessageId: messages.redelivered.id }),
        );
        evidence.coreUnchangedAfterOtherId = (await readBytes()) === bytesAfterMain;
      }
      if (scenario === "oldid") {
        // The decoy stays as it was, and the fake pin inside Core state too.
        evidence.decoyUntouched = isDeepStrictEqual(
          after.messages.find((m) => m.id === messages.old.id),
          messages.old,
        );
        evidence.statePinUntouched = isDeepStrictEqual(
          after.ownerPilotSettlementSite,
          state.ownerPilotSettlementSite,
        );
      }
      evidence.ledgerUnchangedAfterRepeats = ledgerDigest(ledgerFile) === ledgerBefore;
      evidence.lateWrite = await coreWrite((s) => {
        s.settings.dailyBudget = 733;
      });
    } else if (WINDOWS.has(scenario)) {
      // The window: the handler call runs synchronously up to its Context read
      // (the request is already posted when the call returns its promise); the
      // concurrent Core write is enqueued in this very tick, so the Store's
      // queue commits it BEFORE the entry's transaction, which is only enqueued
      // after the Context reply.
      const setStatus = (status) =>
        coreWrite((s) => {
          s.messages.find((m) => m.id === messages.pinned.id).status = status;
        });
      // What another writer's close writes: the same reconciliation Core
      // would commit, bound to the message id that writer names.
      const otherWriter = (authorizationMessageId) =>
        coreWrite((s) =>
          reconcileRetiredOwnerTail(s, history, {
            ...input,
            authorizationMessageId,
            ledgerFileId: id.ledgerFileId,
          }),
        );
      const settleInWindow = async (inject) => {
        const inFlight = call(input);
        // Same synchronous tick as the entry's own snapshot (no await between
        // them): what the in-memory Core state holds at this point is what the
        // entry's evidence read saw.
        const snapshotAtCall = instance.store.snapshot().ownerPilotSettlement ?? null;
        const injection = inject(); // same tick: queued before the entry's transaction
        const w = { snapshotAtCall, injection: await injection };
        const afterInjection = await readState();
        w.result = await settle(inFlight);
        const after = await readState();
        w.coreWrittenByEntry = !isDeepStrictEqual(after, afterInjection);
        w.changedPaths = w.coreWrittenByEntry ? diffPaths(afterInjection, after).sort() : [];
        w.settlement = after.ownerPilotSettlement ?? null;
        w.activations = after.managedRuntimeRoutes.activations.map((r) => [r.state, r.code]);
        return w;
      };
      // What lands in the window, per scenario.
      const landInWindow = {
        // The pinned message drifts after the evidence read.
        window: () => setStatus("queued"),
        // Another writer settles the same facts.
        "window-same": () => otherWriter(input.authorizationMessageId),
        // The same words arrive once more (a week-old message is recorded).
        "window-noise": () =>
          coreWrite((s) => {
            s.messages.push(messages.old);
          }),
        // Another writer's close bound to the OLD same-text id.
        "window-old": () => otherWriter(messages.old.id),
      }[scenario];
      evidence.w1 = await settleInWindow(landInWindow);
      evidence.ledgerUnchangedAfterW1 = ledgerDigest(ledgerFile) === ledgerBefore;
      if (scenario === "window") {
        // The same composition recovers: the drift is undone (an ordinary Core
        // write commits) ...
        evidence.restore = await setStatus("received");
        // ... then the site goes stale inside the window (same tick, before the
        // transaction): a stale-site refusal is an ordinary error too.
        const restoredBytes = await readBytes();
        const stale = call(input);
        site.current = false;
        evidence.siteStaleInWindow = { result: await settle(stale) };
        site.current = true;
        evidence.siteStaleInWindow.coreUnchanged = (await readBytes()) === restoredBytes;
        // Then another writer settles the tail in the window with the OTHER
        // same-text id.
        evidence.w2 = await settleInWindow(() => otherWriter(messages.redelivered.id));
        evidence.ledgerUnchangedAfterW2 = ledgerDigest(ledgerFile) === ledgerBefore;
        const bytes = await readBytes();
        evidence.repeatAfterConflict = await settle(call(input));
        evidence.coreUnchangedAfterRepeat = (await readBytes()) === bytes;
      } else if (scenario === "window-same") {
        // window-same: the retained record is the other writer's; the entry's
        // own repeat returns it, a substituted id cannot ride it.
        const bytes = await readBytes();
        evidence.repeat = await settle(call(input));
        evidence.coreUnchangedAfterRepeat = (await readBytes()) === bytes;
        evidence.substitute = await settle(call(newerInput));
        evidence.coreUnchangedAfterRepeats = (await readBytes()) === bytes;
      } else if (scenario === "window-old") {
        // The other writer's old-id record stands; the pinned id cannot ride
        // it and cannot re-settle the closed tail.
        const bytes = await readBytes();
        evidence.repeatAfterConflict = await settle(call(input));
        evidence.coreUnchangedAfterRepeat = (await readBytes()) === bytes;
      }
      evidence.lateWrite = await coreWrite((s) => {
        s.settings.dailyBudget = 733;
      });
    } else {
      // The scenario's own call is refused before any write; the same refusal
      // repeats; nothing is written; the composition stays usable.
      evidence.refusal = await settle(call(input));
      const afterRefusal = await readState();
      evidence.coreUnchangedAfterRefusal = (await readBytes()) === coreBefore;
      evidence.ledgerUnchangedAfterRefusal = ledgerDigest(ledgerFile) === ledgerBefore;
      evidence.settlement = afterRefusal.ownerPilotSettlement ?? null;
      evidence.activations = afterRefusal.managedRuntimeRoutes.activations.map((r) => [
        r.state,
        r.code,
      ]);
      evidence.statePinRetained = isDeepStrictEqual(
        afterRefusal.ownerPilotSettlementSite,
        state.ownerPilotSettlementSite,
      );
      evidence.refusalRepeat = await settle(call(input));
      if (scenario === "otherledger")
        evidence.oldOnForeignLedger = await settle(call(oldInput));
      evidence.coreUnchangedAfterRefusalRepeat = (await readBytes()) === coreBefore;
      evidence.lateWrite = await coreWrite((s) => {
        s.settings.dailyBudget = 733;
      });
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
