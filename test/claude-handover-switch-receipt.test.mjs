// The switch receipt (claude-handover-switched.json) is a derived record: the
// decision lives in Core. Drill: the trusted writer decided and the receipt
// never reached the stage. Re-running the switch then goes on without the
// writer — Core's record carries exactly this candidate's digests and the
// writer's own view reports it — only once the decision is proven to be this
// stage's own for the candidate start at hand: the trusted record of that
// start (owner-pilot-site.mjs, candidateGeneration: the attempt, the recorded
// writer, the site and the two process identities) and the authorization this
// stage wrote before it asked the writer (the same start, the same digests, the
// decision after both). The step records Core's entry with
// `decided:false`/`reissued:true`, the receipt carries that generation, and
// record-candidate accepts the start only for a receipt of the start in front
// of it; record-candidate does not accept the unavailable pilot start without
// the receipt; the receipt is accepted by reconciling Core's record with the
// writer's own view only — the same entry, no second decision. A record of
// another decision, a writer that reports something else, a receipt of another
// stage or one already present refuse; so does a re-issue with no proven
// authorization (controlled recovery), one of another start under the same
// runtimeId, and a decision that predates the start (another start's decision
// under the same digests). No host, model or Feishu.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAtomicPlugin } from "../src/main.mjs";
import { Store } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { ownerPilotHandoverInEffect } from "../src/managed-owner-pilot-handover.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  candidateStartedAt,
  claudeHandoverProposal,
  claudeHandoverReissueRefusal,
  claudeHandoverSwitchEntry,
  claudeHandoverSwitchReceiptRefusal,
  claudeHandoverSwitchRefusal,
  intentFile,
  pilotStartCurrent,
  readSwitched,
  switchedFile,
} from "../scripts/release/claude-handover-proposal.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const profile = {
  id: "claude-fixture",
  provider: "claude",
  mode: "fixture",
  executable: process.execPath,
  model: "m",
  contractVersion: "claude-dm-v1",
  contract: "c",
  endpoint: "http://127.0.0.1:9",
};

// A generation record as the publisher takes it (owner-pilot-site.mjs,
// candidateGeneration), built around `ps` lines of the shape originalProcess
// prints (ppid, lstart, command under LC_ALL=C) for a start at the given time.
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n) => String(n).padStart(2, "0");
const psLine = (at, command) => {
  const d = new Date(at);
  return `${4242} ${days[d.getDay()]} ${months[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}     ${command}`;
};
const generation = (startedAt, extra = {}) => ({
  stage: "/lab/stage",
  runtimeId: "871c7b4a-0557-4363-9e48-4d784144a758",
  hostPid: 4242,
  pid: 4243,
  contextPid: 4244,
  sqliteId: "16777234/20003217/1794560851365693092",
  candidateId: "16777234/20003220/1794560851365693100",
  stateDirId: "16777234/20003218/1794560851365693101",
  main: psLine(startedAt, "/lab/candidate/orca-plugin.mjs"),
  context: psLine(startedAt + 1000, "/lab/candidate/context-worker.mjs"),
  ownerSqliteId: "16777234/20003219/1794560851365693102",
  lockId: "16777234/20003221/1794560851365693103",
  writerHash: "a".repeat(64),
  attemptHash: "b".repeat(64),
  sealHash: "c".repeat(64),
  ...extra,
});
// The authorization the switch step writes once, before it asks the writer.
const intentFor = (gen, handover, writtenAt) => ({
  stage: gen.stage,
  generation: gen,
  projectId: handover.projectId,
  anchorDigest: handover.anchorDigest,
  activationsDigest: handover.activationsDigest,
  writtenAt,
});

// A temporary site as the switch step finds it (the same shape as
// claude-handover-switch.test.mjs): the settled v6 ledger beside a Core file
// with the anchor, the formally closed route and the owner's private callback.
async function site(t) {
  const f = await fixture(t);
  await f.seed();
  const root = f.domain.actualRoot;
  const workspace = join(f.base, "workspace");
  const ledgerFile = join(root, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','FAKE-OWNER');
    INSERT INTO channels VALUES('p','${ownerPilotChannelId}','private','FAKE-OWNER');
    INSERT INTO conversations VALUES('c','p','${ownerPilotChannelId}','FAKE-OWNER');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'FAKE-OWNER',1,?,'prof',0)").run(ownerPilotApprovalId, workspace);
  db.prepare("INSERT INTO managed_launches VALUES('l','e','FAKE-OWNER',?,'stopped','closed','receipt:stopped')").run(workspace);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    chatId: "oc_dm",
    appId: "FAKE-APP",
    ownerId: "FAKE-OWNER",
    bindingRevision: 0,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const history = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    approvalRevision: 1,
    scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: "FAKE-OWNER",
    endpoint: { endpointId: "FAKE-APP", appId: "FAKE-APP", brand: "feishu", ownerId: "FAKE-OWNER" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspace,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "e",
    sources: [
      { sourceKey: "om_decision_1", eventId: "evt_1", inputDigest: "d".repeat(64), route: "managed", state: "admitted", code: "managed_admitted", dispatchId: "dsp_1" },
    ],
  };
  const file = join(root, "state.json");
  const store = new Store(file);
  await store.load();
  await store.transact((s) => {
    s.messages.push({
      id: randomUUID(),
      projectId: "p",
      direction: "inbound",
      kind: "decision",
      target: { id: "owner", terminalHandle: "t", worktreeId: "w", workspacePath: workspace, harness: "codex" },
      status: "received",
      createdAt: 1,
      source: {
        eventId: "evt_decision",
        messageId: "om_decision",
        chatId: "oc_dm",
        actorId: "FAKE-OWNER",
        value: { projectId: "p", decisionId: "dec_1", version: 1, choice: "start" },
      },
    });
  });
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, "utf8")),
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: { version: 1, activations: [history] },
    }),
    { mode: 0o600 },
  );
  const proposalFile = join(root, "claude-proposal.json");
  writeFileSync(proposalFile, JSON.stringify({ version: 1, projectId: "p", profile }));
  const disk = async () => JSON.parse(readFileSync(file, "utf8"));
  const derive = async () =>
    claudeHandoverProposal({
      file: proposalFile,
      state: await disk(),
      projectId: "p",
      settlement: pilotSettlement({ ledgerFile, state: await disk(), projectId: "p" }),
    });
  const activate = async (claude) => {
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {},
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
        managedClaudeRouting: claude,
      },
      { native: null, orca: { async workspaces() { return []; }, async send() { return { status: "input_accepted" }; } } },
    );
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    const call = (name, input = { projectId: "p" }) => f.handlers.get(name)(input);
    return {
      snapshot: () => call("snapshot"),
      decide: () => call("decide-owner-pilot-claude-handover"),
      async close() {
        await plugin.close();
        f.handle = null;
      },
    };
  };
  return { root, file, ledgerFile, proposalFile, disk, derive, activate };
}

test("a lost switch receipt is re-issued only against this start's record and this stage's authorization, by reconciling Core's record with the writer's view; nothing is decided twice", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const stage = join(s.root, "stage");
  const derived = await s.derive();
  const { handover } = derived;
  const a = await s.activate({ projects: derived.proposal.projects, profile });
  try {
    // This start's trusted record (the candidate began a minute ago) and the
    // authorization the step writes before it asks the writer.
    const gen = generation(Date.now() - 60_000, { stage });
    const intent = intentFor(gen, handover, Date.now());
    // The switch step as the publisher runs it, with the receipt present or not
    // and with whatever proof of the start it has.
    const check = async (candidate, switched = null, candidateHandover = handover) =>
      claudeHandoverSwitchRefusal({
        handover: candidateHandover,
        state: await s.disk(),
        settlement: pilotSettlement({ ledgerFile: s.ledgerFile, state: await s.disk(), projectId: "p" }),
        snapshot: await a.snapshot(),
        switched,
        stage,
        ...(candidate && { candidate }),
      });
    // Before any decision the step needs no proof: a fresh decision asks the
    // writer now. An authorization already in the stage must still be this
    // start's (a failed earlier run of this stage leaves its own).
    assert.equal(await check({ generation: gen, intent: null }), null);
    assert.equal(await check({ generation: gen, intent: intentFor(gen, handover, Date.now()) }), null);
    assert.equal((await check({ generation: gen, intent: intentFor({ ...gen, pid: 5243 }, handover, Date.now()) })).code, "CLAUDE_HANDOVER_GENERATION");
    const entry = await a.decide();
    assert.deepEqual(entry.routing, { status: "composed" });
    assert.ok(intent.writtenAt <= entry.decidedAt, "the authorization precedes the decision");
    const ledgerBefore = sha(readFileSync(s.ledgerFile));
    const record = (await s.disk()).ownerPilotClaudeHandover;
    const { routing, ...persisted } = entry;
    assert.deepEqual(record, { version: 1, projectId: "p", handovers: [persisted] });
    // The receipt never reached the stage. Run again: the same site, Core's
    // record carrying exactly this candidate's digests and the writer's own
    // view reporting it. Without this start's record the step refuses and
    // leaves Core's record to controlled recovery (a re-prepared candidate
    // carries it as in effect); the writer is not asked either way.
    assert.equal(existsSync(join(stage, switchedFile)), false);
    assert.equal(readSwitched(stage), null);
    assert.equal((await check()).code, "CLAUDE_HANDOVER_GENERATION");
    assert.equal((await check({ generation: gen })).code, "CLAUDE_HANDOVER_GENERATION");
    // Counter-example: the same runtimeId, site and ledger, another start —
    // another pid, attempt and writer record. Its authorization does not stand
    // for this start, nor this start's for it; the pair is only proven when
    // the decision came after that start too (below, the other way round).
    const other = generation(Date.now() - 3_600_000, { stage, pid: 5243, contextPid: 5244, attemptHash: "d".repeat(64), writerHash: "e".repeat(64) });
    assert.equal(other.runtimeId, gen.runtimeId);
    assert.equal(other.sqliteId, gen.sqliteId);
    assert.equal((await check({ generation: gen, intent: intentFor(other, handover, intent.writtenAt) })).code, "CLAUDE_HANDOVER_GENERATION");
    assert.equal((await check({ generation: other, intent: intentFor(gen, handover, intent.writtenAt) })).code, "CLAUDE_HANDOVER_GENERATION");
    // Counter-example: the same digests, a decision made before this start —
    // another start's decision (the start in front of the step began an hour
    // after it), however the authorization reads.
    const later = generation(entry.decidedAt + 3_600_000, { stage });
    assert.equal((await check({ generation: later, intent: intentFor(later, handover, intent.writtenAt) })).code, "CLAUDE_HANDOVER_OTHER_STAGE");
    // The authorization written after the decision: not this stage's.
    assert.equal((await check({ generation: gen, intent: intentFor(gen, handover, entry.decidedAt + 1) })).code, "CLAUDE_HANDOVER_OTHER_STAGE");
    // Proven: the same start, the same digests, the decision after both.
    assert.equal(await check({ generation: gen, intent }), null);
    // record-candidate does not accept the unavailable start without the receipt.
    assert.equal(pilotStartCurrent(await a.snapshot(), { handover, switched: null }).code, "PILOT_START_UNAVAILABLE");
    // The step's entry is Core's record; the writer is not asked to decide.
    const live = ownerPilotHandoverInEffect(await s.disk(), "p");
    assert.deepEqual(
      { projectId: "p", ...live },
      { projectId: "p", decidedAt: entry.decidedAt, notBefore: entry.notBefore, anchorDigest: handover.anchorDigest, activationsDigest: handover.activationsDigest },
    );
    let decisions = 0;
    const step = claudeHandoverSwitchEntry({
      handover,
      live,
      decide: () => {
        decisions++;
        return a.decide();
      },
    });
    assert.deepEqual(step, { entry: { projectId: "p", ...live }, decided: false, reissued: true });
    assert.equal(decisions, 0);
    // A record of another decision is not this stage's: refused, nothing decided.
    const decided = await s.disk();
    const settlement = () => pilotSettlement({ ledgerFile: s.ledgerFile, state: decided, projectId: "p" });
    const otherRecord = { ...decided, ownerPilotClaudeHandover: { version: 1, projectId: "p", handovers: [{ ...persisted, anchorDigest: "0".repeat(64) }] } };
    assert.equal(
      claudeHandoverSwitchRefusal({ handover, state: otherRecord, settlement: settlement(), snapshot: await a.snapshot(), switched: null }).code,
      "CLAUDE_HANDOVER_BINDING",
    );
    // The writer not reporting Core's record; a site no longer settled.
    const view = await a.snapshot();
    assert.equal(
      claudeHandoverSwitchRefusal({ handover, state: decided, settlement: settlement(), snapshot: { ...view, ownerPilotClaudeHandover: undefined }, switched: null }).code,
      "CLAUDE_HANDOVER_WRITER_VIEW",
    );
    assert.equal(
      claudeHandoverSwitchRefusal({ handover, state: decided, settlement: { settled: false, message: "Pilot ledger is missing" }, snapshot: view, switched: null }).code,
      "CLAUDE_HANDOVER_UNSETTLED",
    );
    // A receipt of another stage, or one already present: never a second write.
    assert.equal(
      claudeHandoverSwitchRefusal({ handover, state: decided, settlement: settlement(), snapshot: view, switched: { stage: "other", entry: step.entry }, stage }).code,
      "CLAUDE_HANDOVER_FOREIGN_RECEIPT",
    );
    assert.equal(
      claudeHandoverSwitchRefusal({ handover, state: decided, settlement: settlement(), snapshot: view, switched: { stage, entry: step.entry }, stage }).code,
      "CLAUDE_HANDOVER_ALREADY_SWITCHED",
    );
    // The re-issued receipt: Core's entry, verified against the writer's view,
    // naming the start it was re-issued for.
    const reissued = { stage, runtimeId: "fixture", sqliteId: "fixture", generation: gen, entry: step.entry, decided: step.decided, reissued: step.reissued };
    assert.equal(
      claudeHandoverSwitchReceiptRefusal({ handover, entry: reissued.entry, state: await s.disk(), snapshot: await a.snapshot() }),
      null,
    );
    // A re-issued receipt that differs from the writer's view is not accepted.
    assert.equal(
      pilotStartCurrent(await a.snapshot(), { handover, switched: { ...reissued, entry: { ...reissued.entry, decidedAt: entry.decidedAt + 1 } } }).code,
      "PILOT_START_UNAVAILABLE",
    );
    // record-candidate: the receipt must be of the start in front of it. Another
    // start's receipt under the same runtimeId, or one naming no start, is not current.
    assert.equal(pilotStartCurrent(view, { handover, switched: reissued, generation: gen }), null);
    assert.equal(pilotStartCurrent(view, { handover, switched: { ...reissued, generation: other }, generation: gen }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent(view, { handover, switched: { ...reissued, generation: undefined }, generation: gen }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent(view, { handover, switched: reissued }), null);
    // The decision was not repeated: the same record, the same entry when asked.
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, record);
    assert.equal(decisions, 0);
    assert.deepEqual(await a.decide(), entry);
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, record);
    // The reconciliation read only: the ledger bytes are as the writer left them.
    assert.equal(sha(readFileSync(s.ledgerFile)), ledgerBefore);
    // A candidate derived while the handover was already in effect is only
    // verified: the same entry, neither decided nor re-issued, no authorization needed.
    const carried = { ...handover, inEffect: { decidedAt: entry.decidedAt, notBefore: entry.notBefore } };
    assert.equal(await check(undefined, null, carried), null);
    assert.deepEqual(claudeHandoverSwitchEntry({ handover: carried, live, decide: () => assert.fail("decided again") }), {
      entry: { projectId: "p", ...live },
      decided: false,
      reissued: false,
    });
  } finally {
    await a.close();
  }
});

test("the re-issue proof reads the candidate's start from its ps line and binds the authorization to that very start", () => {
  const t0 = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  const gen = generation(t0);
  assert.equal(candidateStartedAt(gen), t0);
  // The line this host's ps prints for a live process (a sandbox may refuse
  // /bin/ps, or carry a TZ that misdates it; the shaped sample above carries
  // the format either way).
  let printed = null;
  if (process.env.TZ === undefined) {
    try {
      printed = execFileSync("/bin/ps", ["-ww", "-p", String(process.pid), "-o", "ppid=,lstart=,command="], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      }).trim();
    } catch {}
  }
  if (printed !== null) assert.ok(Math.abs(candidateStartedAt({ main: printed }) - Date.now()) < 60_000, printed);
  assert.equal(candidateStartedAt({ main: "4242 started later" }), null);
  assert.equal(candidateStartedAt({ main: "4242 Foo Nov 28 19:24:26 2026 x" }), null);
  assert.equal(candidateStartedAt({ main: psLine(t0).replace(days[new Date(t0).getDay()], days[(new Date(t0).getDay() + 1) % 7]) }), null);
  assert.equal(candidateStartedAt({ main: psLine(t0).replace(months[new Date(t0).getMonth()], months[(new Date(t0).getMonth() + 1) % 12]) }), null);
  assert.equal(candidateStartedAt(undefined), null);
  const live = { decidedAt: t0 + 5_000, notBefore: t0 + 1_000, anchorDigest: "a".repeat(64), activationsDigest: "b".repeat(64) };
  const handover = { version: 1, projectId: "p", anchorDigest: live.anchorDigest, activationsDigest: live.activationsDigest };
  const intent = intentFor(gen, handover, t0 + 4_000);
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: gen, intent } }), null);
  // No trusted record of the start, no authorization: controlled recovery only.
  for (const candidate of [
    undefined,
    { generation: gen },
    { intent },
    { generation: { ...gen, main: "4242 no start here" }, intent },
    { generation: { runtimeId: gen.runtimeId }, intent },
  ])
    assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate }).code, "CLAUDE_HANDOVER_GENERATION");
  // Counter-example 1: the same runtimeId, site, ledger and package, another
  // start (another Main pid and attempt record): neither its authorization nor
  // its record stands for this start.
  const other = generation(t0, { pid: 5243, contextPid: 5244, attemptHash: "d".repeat(64) });
  assert.equal(other.runtimeId, gen.runtimeId);
  assert.equal(other.candidateId, gen.candidateId);
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: other, intent } }).code, "CLAUDE_HANDOVER_GENERATION");
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: gen, intent: intentFor(other, handover, t0 + 4_000) } }).code, "CLAUDE_HANDOVER_GENERATION");
  // Counter-example 2: the same digests, a decision that predates the start.
  const later = generation(t0 + 60_000);
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: later, intent: intentFor(later, handover, t0 + 4_000) } }).code, "CLAUDE_HANDOVER_OTHER_STAGE");
  // The authorization written after the decision, or for other digests, or for
  // another stage: not this stage's.
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: gen, intent: intentFor(gen, handover, t0 + 5_001) } }).code, "CLAUDE_HANDOVER_OTHER_STAGE");
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: gen, intent: { ...intent, anchorDigest: "0".repeat(64) } } }).code, "CLAUDE_HANDOVER_GENERATION");
  assert.equal(claudeHandoverReissueRefusal({ live, handover, candidate: { generation: gen, intent: { ...intent, stage: "/lab/other" } } }).code, "CLAUDE_HANDOVER_GENERATION");
});

// The step itself is host-bound (no test spawns it); its wiring is pinned by
// position: the stage travels with the receipt, the entry comes from the helper
// whose decide is the only place the writer is asked, the receipt carries what
// this run did, and the re-issue is bound to the candidate's trusted start
// record and to the authorization written before the writer is asked.
test("the switch step re-issues through claudeHandoverSwitchEntry and asks the writer in no other place", () => {
  const source = readFileSync(new URL("../scripts/stage-owner-pilot.mjs", import.meta.url), "utf8");
  const step = source.slice(
    source.indexOf('if (action === "switch-claude-handover") {'),
    source.indexOf('if (action === "record-candidate" || action === "observe-before-rollback") {'),
  );
  assert.match(step, /need\(!switched \|\| switched\.stage === stage, "Foreign switch receipt"\)/);
  assert.match(step, /need\(!process\.env\.TZ, "The publisher's TZ would misdate the candidate's start"\)/);
  assert.match(step, /const generation = candidateGeneration\(spec, p, Number\(children\[0\]\[1\]\)\);/);
  assert.match(step, /const intent = readIntent\(stage\);/);
  assert.match(step, /claudeHandoverSwitchRefusal\(\{ handover, state, settlement, snapshot, switched, stage, candidate: \{ generation, intent \} \}\)/);
  assert.match(step, /const \{ entry, decided, reissued \} = claudeHandoverSwitchEntry\(\{/);
  assert.match(step, /live: ownerPilotHandoverInEffect\(state, handover\.projectId\),/);
  assert.match(
    step,
    /decide: \(\) =>\s+hostQuery\(spec, \[\s+"plugin", "dev", "request", spec\.candidate, "decide-owner-pilot-claude-handover",/,
  );
  assert.equal(step.match(/decide-owner-pilot-claude-handover/g).length, 1);
  // The authorization is written once, before the writer can be asked, only
  // when the step is about to decide or re-issue (never for a verification).
  assert.match(step, /if \(!handover\.inEffect && !intent\)\s+jsonFile\(join\(stage, intentFile\), \{/);
  assert.match(step, /jsonFile\(join\(stage, intentFile\), \{\s+stage,\s+generation,\s+projectId: handover\.projectId,\s+anchorDigest: handover\.anchorDigest,\s+activationsDigest: handover\.activationsDigest,\s+writtenAt: Date\.now\(\),\s+\}\);/);
  assert.ok(step.indexOf("jsonFile(join(stage, intentFile)") < step.indexOf("claudeHandoverSwitchEntry({"));
  assert.match(step, /claudeHandoverSwitchReceiptRefusal\(\{ handover, entry, state: after, snapshot: snapshotAfter \}\)/);
  assert.match(step, /jsonFile\(join\(stage, switchedFile\), \{\s+stage,\s+runtimeId: spec\.runtimeId,\s+sqliteId: spec\.sqliteId,\s+generation,\s+entry: \{ projectId: handover\.projectId, \.\.\.entry \},/);
  assert.match(step, /decided,\n\s+\.\.\.\(reissued && \{ reissued: true \}\),/);
  // record-candidate binds the receipt to the start in front of it.
  const record = source.slice(
    source.indexOf('if (action === "record-candidate" || action === "observe-before-rollback") {'),
    source.indexOf('if (action === "seal-rollback") {'),
  );
  assert.match(record, /pilotStartCurrent\(snapshot, \{\s+handover: spec\.managedClaudeHandover,\s+switched: readSwitched\(stage\),\s+generation,\s+\}\)/);
});
