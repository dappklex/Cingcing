// Independent review of d2ecae2 ("Fence Claude handover withdrawal on verified
// drain evidence"): the ledger identity certificate, the drain-gated withdrawal
// and the anchor-only suspension, at two levels.
//
// Pure cases (no CLI run, no model, no Feishu): the certificate as the file
// proves it — first creation, a failed first creation, deletion and replacement
// after the route ran, a ledger whose certificate was replaced with it, an old
// ledger without one, and the drain state through the real route object.
//
// Entry cases (the real atomic plugin's handlers on the isolated fixture, the
// real Claude Code 2.1.81 CLI against the loopback model, Feishu stand-ins):
// what the operator can and cannot reach from the product when the ledger is
// unverifiable — the Core record on a refusal, the implicit creation of a
// ledger, unrelated private chats and old claims, the legitimate drain.
//
// A FACT pins the behaviour of the reviewed revision. Nothing reaches the live
// gateway, Feishu or production.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/core.mjs";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  handoverDigest,
  ownerPilotHandoverProof,
} from "../src/managed-owner-pilot-handover.mjs";
import { ConversationStore, inspectManagedClaudeLedger } from "../src/conversation-store.mjs";
import {
  openManagedClaudeClaims,
  requireManagedClaudeLedger,
  startManagedClaudeRouting,
} from "../src/managed-claude-routing.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const drain = { code: "claude_handover_drain_unconfirmed" };
const hex64 = /^[a-f0-9]{64}$/;
const sha256 = async (file) =>
  createHash("sha256").update(await readFile(file)).digest("hex");
const sidecars = (file) =>
  ["-journal", "-wal", "-shm"].filter((suffix) => existsSync(file + suffix));
const eventually = async (probe, what, timeout = 60000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + what);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pure level: the certificate as the file proves it.
// ---------------------------------------------------------------------------
const decidedAt = 1_764_000_000_000;
const anchor = {
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "cli_fixture",
  ownerId: "ou_owner",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
};
const activation = {
  activationId: "op_1",
  approvalId: ownerPilotApprovalId,
  approvalRevision: 1,
  scope: { projectId: "p", channelId: "owner-pilot:" + ownerPilotApprovalId, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  actorId: "ou_owner",
  endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
  targetId: "owner",
  bindingRevision: 0,
  workspaceRealpath: "",
  profileId: "prof",
  profileRevision: 1,
  contractVersion: "cv",
  costApprovalId: "cost",
  state: "blocked",
  code: "closed",
  enrollmentId: "enr_1",
  sources: [
    {
      sourceKey: "om_decision_1",
      eventId: "evt_1",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dsp_1",
    },
  ],
};
const handoff = {
  version: 1,
  anchorDigest: handoverDigest(anchor),
  activationsDigest: handoverDigest([activation]),
};
const profile = {
  id: "claude-fixture",
  provider: "claude",
  mode: "fixture",
  // Composition only checks that the executable is a file; nothing is run.
  executable: process.execPath,
  model: "m",
  contractVersion: "claude-dm-v1",
  contract: "c",
  endpoint: "http://127.0.0.1:9",
};

async function pure(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "claude-identity-review-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const other = join(root, "other");
  await mkdir(workspace);
  await mkdir(other);
  const file = join(root, "managed-claude.sqlite");
  const state = {
    projects: [
      { id: "p", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: workspace },
      { id: "q", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: other },
    ],
    messages: [],
    events: [],
    ownerPilotLedger: anchor,
    managedRuntimeRoutes: { version: 1, activations: [activation] },
    ownerPilotClaudeHandover: {
      version: 1,
      projectId: "p",
      handovers: [
        {
          decidedAt,
          notBefore: decidedAt,
          anchorDigest: handoff.anchorDigest,
          activationsDigest: handoff.activationsDigest,
        },
      ],
    },
  };
  const core = { snapshot: () => state, subscribeCommitted: () => () => {} };
  const handoverBinding = { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff };
  const compose = (options = {}) =>
    startManagedClaudeRouting({
      projects: [handoverBinding],
      profile,
      file,
      core,
      ...options,
    });
  // The Core record, as the decide entry persists it: no ledger identity.
  const record = () => JSON.parse(JSON.stringify(state.ownerPilotClaudeHandover));
  return { root, file, state, core, handoverBinding, compose, record };
}
// A claim row the route itself would have written for a served source. The
// route registers the agent and the channel before claiming; an old ledger
// from before the certificate still carries those rows of its own project.
const insertClaim = (file, messageId = "om_ran", { registered = true } = {}) => {
  const db = new DatabaseSync(file);
  try {
    if (!registered)
      db.exec(`
        INSERT INTO agents(project,id) VALUES('p','claude');
        INSERT INTO channels(project,id,kind,main_agent) VALUES('p','dm:oc_dm','private','claude');
      `);
    db.exec(`
      INSERT INTO claude_dm_sources(project,channel,message_id,event_id,actor_id,claimed_at)
      VALUES('p','dm:oc_dm','${messageId}','evt_${messageId}','ou_owner',1);
    `);
  } finally {
    db.close();
  }
};
// A live owned session of project p on a channel the live route does not own
// (an old enrollment's session): conversations + owned_sessions rows only.
// With `register` the channel row is created too (a ledger the route never
// composed); otherwise the route's own channel row satisfies the FK.
const insertLiveSession = (file, { id = "s_live", channel = "dm:oc_dm", register = false } = {}) => {
  const db = new DatabaseSync(file);
  try {
    if (register)
      db.exec(`INSERT INTO channels(project,id,kind,main_agent) VALUES('p','${channel}','private','claude');`);
    db.exec(`
      INSERT INTO conversations(id,project,channel,agent) VALUES('c_${id}','p','${channel}','claude');
      INSERT INTO owned_sessions(
        id,conversation,provider,provider_session,capability_version,generation,
        contract_version,runtime_owner,ownership_epoch,creation_receipt,origin,
        access_mode,channel_kind,state,contract_receipt,stop_receipt
      ) VALUES(
        '${id}','c_${id}','claude','provider-session-${id}','claude-dm-v1',1,
        'claude-dm-v1','claude-dm-a',1,'creation-receipt-${id}','new-owned',
        'read-only','private','active','contract-receipt-${id}',NULL
      );
    `);
  } finally {
    db.close();
  }
};
const settleSession = (file) => {
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE owned_sessions SET state='released' WHERE state='active'");
  } finally {
    db.close();
  }
};
const identityTable = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='claude_ledger_identity'")
      .all().length;
  } finally {
    db.close();
  }
};
// Certificate rows in the ledger, when the table exists.
const identityRows = (file) => {
  if (!identityTable(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT count(*) n FROM claude_ledger_identity").get().n;
  } finally {
    db.close();
  }
};
// The store's own drain audit, read through a plain open of the stopped file.
const drainStateOf = (file) => {
  const store = new ConversationStore(file, { claudeRouting: true });
  try {
    return store.claudeDrainState("p");
  } finally {
    store.close();
  }
};

test("REVIEW-FACT LI-P1 pure: without a ledger nothing is a ledger — only createLedger:true may create one, every other handover composition refuses and leaves the path empty", async (t) => {
  const h = await pure(t);
  assert.deepEqual(requireManagedClaudeLedger(h.file, { createLedger: true }), {
    fileId: null,
    create: true,
  });
  assert.equal(existsSync(h.file), false, "the proof itself creates nothing");
  assert.throws(() => requireManagedClaudeLedger(h.file), drain);
  assert.equal(existsSync(h.file), false);
  assert.equal(inspectManagedClaudeLedger(h.file), null);
  // The shapes a resumed decision and an activation pass: no createLedger.
  for (const options of [{}, { createLedger: false }]) {
    await assert.rejects(h.compose(options), drain);
    assert.equal(existsSync(h.file), false, "the refused composition creates no ledger");
    assert.deepEqual(sidecars(h.file), []);
  }
  // The first decision's shape creates and certifies it in one step.
  const route = await h.compose({ createLedger: true });
  try {
    assert.equal(existsSync(h.file), true);
    const proof = inspectManagedClaudeLedger(h.file);
    assert.match(proof.fileId, hex64);
    assert.deepEqual(requireManagedClaudeLedger(h.file), { fileId: proof.fileId, create: false });
    // The Core record carries nothing to compare the proof with.
    assert.deepEqual(Object.keys(h.record().handovers[0]).sort(), [
      "activationsDigest",
      "anchorDigest",
      "decidedAt",
      "notBefore",
    ]);
  } finally {
    await route.close();
  }
  assert.deepEqual(sidecars(h.file), [], "a clean close leaves no sidecar");
});

test("REVIEW-FACT LI-P2 pure: a failed first creation leaves nothing behind — the path is still a first creation afterwards, and a composition that cannot create the file refuses without a ledger", async (t) => {
  const h = await pure(t);
  // The path holds a directory.
  await mkdir(h.file);
  assert.throws(() => requireManagedClaudeLedger(h.file, { createLedger: true }), drain);
  assert.equal(statSync(h.file).isDirectory(), true);
  await assert.rejects(h.compose({ createLedger: true }), drain);
  assert.equal(statSync(h.file).isDirectory(), true, "still the directory");
  assert.equal(sidecars(h.file).length, 0, "nothing beside the path");
  // The operator removes the directory: the next decision's proof is a first
  // creation again (nothing recorded that one was attempted and failed).
  await rm(h.file, { recursive: true });
  assert.deepEqual(requireManagedClaudeLedger(h.file, { createLedger: true }), {
    fileId: null,
    create: true,
  });
  // The parent is a file: the file cannot be created at all.
  const parent = join(h.root, "parent-is-a-file");
  await writeFile(parent, "not a directory\n");
  const unreachable = join(parent, "managed-claude.sqlite");
  const composeThere = () =>
    startManagedClaudeRouting({
      projects: [h.handoverBinding],
      profile,
      file: unreachable,
      core: h.core,
      createLedger: true,
    });
  assert.deepEqual(requireManagedClaudeLedger(unreachable, { createLedger: true }), {
    fileId: null,
    create: true,
  });
  await assert.rejects(composeThere, drain);
  assert.equal(readFileSync(parent, "utf8"), "not a directory\n", "the parent is untouched");
  assert.equal(existsSync(unreachable), false);
  // Fixed: a first creation succeeds and certifies.
  await rm(parent);
  await mkdir(parent);
  const route = await composeThere();
  try {
    assert.match(inspectManagedClaudeLedger(unreachable).fileId, hex64);
    assert.equal(await route.withdraw("p"), true, "an empty ledger is drained");
  } finally {
    await route.close();
  }
});

test("REVIEW-FACT LI-P3 pure: a ledger the route wrote to, deleted — the next composition refuses, creates nothing, and its old claims are no longer known", async (t) => {
  const h = await pure(t);
  const route = await h.compose({ createLedger: true });
  insertClaim(h.file);
  await route.close();
  const before = inspectManagedClaudeLedger(h.file);
  assert.ok(before);
  await rm(h.file);
  assert.equal(inspectManagedClaudeLedger(h.file), null);
  assert.throws(() => requireManagedClaudeLedger(h.file), drain);
  for (const options of [{}, { createLedger: false }]) {
    await assert.rejects(h.compose(options), drain);
    assert.equal(existsSync(h.file), false, "no implicit ledger");
  }
  // The residue reader has nothing: an old claim is no longer recognisable.
  assert.equal(openManagedClaudeClaims({ file: h.file }), null);
});

test("REVIEW-FACT LI-P4 pure: replaced by a copy of itself — refused and the copy untouched; the same file moved aside and back — accepted with its identity", async (t) => {
  const h = await pure(t);
  const route = await h.compose({ createLedger: true });
  insertClaim(h.file);
  await route.close();
  const original = inspectManagedClaudeLedger(h.file);
  const aside = join(h.root, "aside.sqlite");
  await rename(h.file, aside);
  await copyFile(aside, h.file);
  const bytes = await sha256(h.file);
  assert.equal(inspectManagedClaudeLedger(h.file), null, "same bytes, another file");
  assert.throws(() => requireManagedClaudeLedger(h.file), drain);
  await assert.rejects(h.compose({}), drain);
  assert.equal(await sha256(h.file), bytes, "the refusal writes nothing");
  assert.deepEqual(sidecars(h.file), []);
  // The original back at the path: its identity survived the rename.
  await rm(h.file);
  await rename(aside, h.file);
  assert.deepEqual(inspectManagedClaudeLedger(h.file), original);
  const again = await h.compose({});
  try {
    assert.equal(
      openManagedClaudeClaims({ file: h.file }).claims("p", "oc_dm", "om_ran"),
      true,
      "the claim is known again",
    );
    assert.equal(await again.withdraw("p"), true, "a settled ledger drains");
  } finally {
    await again.close();
  }
  await openManagedClaudeClaims({ file: h.file })?.close();
});

test("REVIEW-FACT LI-P5 pure (counterexample): the certificate is the file's own statement — a ledger replaced together with a recomputed certificate is accepted, and so is an empty one; the drain then reads the replacement", async (t) => {
  const h = await pure(t);
  // The ledger that ran: one claim, certified.
  const route = await h.compose({ createLedger: true });
  insertClaim(h.file);
  await route.close();
  const original = inspectManagedClaudeLedger(h.file);
  // (a) A copy of it, with the certificate row deleted and re-certified in
  // place by the same public API any composition uses.
  const aside = join(h.root, "forged-copy.sqlite");
  await copyFile(h.file, aside);
  const db = new DatabaseSync(aside);
  db.exec("DELETE FROM claude_ledger_identity");
  db.close();
  const forge = new ConversationStore(aside, { claudeRouting: true });
  const forged = forge.certifyClaudeLedgerIdentity();
  forge.close();
  assert.match(forged, hex64);
  assert.notEqual(forged, original.fileId);
  await rename(aside, h.file);
  assert.equal(inspectManagedClaudeLedger(h.file).fileId, forged, "the forged certificate passes");
  const resumed = await h.compose({});
  try {
    assert.equal(await resumed.withdraw("p"), true, "the withdrawal trusts the replacement");
  } finally {
    await resumed.close();
  }
  // (b) Minimal: an empty ledger at the path, certified by a plain open — no
  // claim, no turn, nothing. It passes the same inspection and drains.
  await rm(h.file);
  const empty = new ConversationStore(h.file, { claudeRouting: true });
  const emptyId = empty.certifyClaudeLedgerIdentity();
  empty.close();
  assert.equal(inspectManagedClaudeLedger(h.file).fileId, emptyId);
  const residue = openManagedClaudeClaims({ file: h.file });
  assert.equal(residue.claims("p", "oc_dm", "om_ran"), false, "the claim is forgotten");
  residue.close();
  const onEmpty = await h.compose({});
  try {
    assert.equal(await onEmpty.withdraw("p"), true, "drained: the ledger says nothing ran");
  } finally {
    await onEmpty.close();
  }
});

test("REVIEW-FACT LI-P6 pure: an old ledger without the certificate is refused for a handover and left as it is; any non-handover composition that opens it writes the certificate, after which the handover trusts it", async (t) => {
  const h = await pure(t);
  // A ledger from before the certificate existed: the Claude tables, no
  // identity table.
  new ConversationStore(h.file, { claudeRouting: true }).close();
  const db = new DatabaseSync(h.file);
  db.exec("DROP TABLE claude_ledger_identity");
  db.close();
  insertClaim(h.file, "om_ran", { registered: false });
  const bytes = await sha256(h.file);
  assert.equal(inspectManagedClaudeLedger(h.file), null);
  assert.throws(() => requireManagedClaudeLedger(h.file), drain);
  await assert.rejects(h.compose({ createLedger: true }), drain, "even a first decision");
  await assert.rejects(h.compose({}), drain);
  assert.equal(await sha256(h.file), bytes, "the refusal is read-only");
  assert.equal(identityTable(h.file), 0, "no certificate written");
  // The ordinary path: a composition without a handoff opens the same file
  // without inspecting it and certifies it.
  const ordinary = await startManagedClaudeRouting({
    projects: [{ projectId: "q", ownerId: "ou_owner", appId: "cli_fixture" }],
    profile,
    file: h.file,
    core: h.core,
  });
  await ordinary.close();
  assert.equal(identityTable(h.file), 1, "the ordinary composition stamped it");
  assert.deepEqual(requireManagedClaudeLedger(h.file).create, false);
  const trusted = await h.compose({});
  try {
    assert.equal(await trusted.withdraw("p"), true, "now the handover trusts the old ledger");
  } finally {
    await trusted.close();
  }
});

test("REVIEW-FACT LI-P7 pure: the legitimate drain through the route object — resolves on a settled ledger, refuses on a live row and retires the binding, resolves again once the row settles across a recomposition", async (t) => {
  const h = await pure(t);
  const first = await h.compose({ createLedger: true });
  assert.equal(await first.withdraw("p"), true, "nothing ever ran: drained");
  await first.close();
  const second = await h.compose({});
  assert.equal(second.status("p").status, "active");
  insertLiveSession(h.file);
  await assert.rejects(second.withdraw("p"), drain);
  assert.equal(second.status("p").status, "retired", "the refused withdrawal retired the binding");
  await second.close().catch(() => {});
  settleSession(h.file);
  const third = await h.compose({});
  try {
    assert.equal(await third.withdraw("p"), true, "settled: drained");
  } finally {
    await third.close();
  }
});

test("REVIEW-FACT LI-P8 pure: a journal sidecar at the path makes the ledger unconfirmed until it is gone", async (t) => {
  const h = await pure(t);
  const route = await h.compose({ createLedger: true });
  await route.close();
  const proof = inspectManagedClaudeLedger(h.file);
  await writeFile(h.file + "-journal", "");
  assert.equal(inspectManagedClaudeLedger(h.file), null);
  assert.throws(() => requireManagedClaudeLedger(h.file), drain);
  await rm(h.file + "-journal");
  assert.deepEqual(inspectManagedClaudeLedger(h.file), proof);
});

// ---------------------------------------------------------------------------
// Entry level: the atomic plugin's handlers on the isolated fixture.
// ---------------------------------------------------------------------------
const claudeExecutable = await (async () => {
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const requiresCli = (t) => {
  if (!claudeExecutable) {
    t.skip("Claude Code 2.1.81 is required");
    return false;
  }
  return true;
};
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
const reply = (body) => {
  const wire = JSON.stringify(body.messages);
  return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
};
const wireTime = (ms) => String(ms);
const pilotCommand = "/cingcing-pilot 恢复这次零提交试验";
const future = () => Date.now() + 3_600_000;

const anchorFor = (projectId, chatId, appId, ownerId) => ({
  approvalId: ownerPilotApprovalId,
  projectId,
  chatId,
  appId,
  ownerId,
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
const pilotRoute = (anchor, workspace, extra = {}) => ({
  activationId: "opilot_1",
  approvalId: anchor.approvalId,
  approvalRevision: 1,
  scope: { projectId: anchor.projectId, channelId: "owner-pilot:" + anchor.approvalId, agentId: "owner" },
  sourceAudience: { externalChatId: anchor.chatId, chatType: "p2p" },
  actorId: anchor.ownerId,
  endpoint: { endpointId: anchor.appId, appId: anchor.appId, brand: "feishu", ownerId: anchor.ownerId },
  targetId: "owner",
  profileId: "codex-restricted-170",
  bindingRevision: anchor.bindingRevision,
  workspaceRealpath: workspace,
  profileRevision: 1,
  contractVersion: "managed-v1",
  costApprovalId: "cap_pilot",
  state: "activating",
  code: "activation_pending",
  enrollmentId: null,
  sources: [],
  ...extra,
});
async function closePilot(store, anchor, workspace) {
  await store.transact((s) => {
    s.ownerPilotLedger = anchor;
    s.managedRuntimeRoutes = { version: 1, activations: [pilotRoute(anchor, workspace)] };
  });
  await store.transact((s) => {
    const r = s.managedRuntimeRoutes.activations[0];
    r.state = "enabled";
    r.code = "enabled";
    r.enrollmentId = "enr_pilot";
  });
  await store.transact((s) =>
    s.managedRuntimeRoutes.activations[0].sources.push({
      sourceKey: "om_pilot_decision",
      eventId: "evt_pilot_decision",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "pending",
      code: "managed_pending",
      dispatchId: null,
    }),
  );
  await store.transact((s) => {
    const first = s.managedRuntimeRoutes.activations[0].sources[0];
    first.state = "admitted";
    first.code = "managed_admitted";
    first.dispatchId = "dsp_pilot";
  });
  await store.transact((s) => {
    const r = s.managedRuntimeRoutes.activations[0];
    r.state = "blocked";
    r.code = "closed";
  });
}
function ledgerAt(file) {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  try {
    return {
      claims: rows("SELECT message_id AS messageId FROM claude_dm_sources ORDER BY message_id").map((r) => r.messageId),
      turns: rows("SELECT status FROM managed_turns ORDER BY input_seq").map((r) => r.status),
      launches: rows("SELECT state FROM managed_launches ORDER BY id").map((r) => r.state),
      fenced: rows("SELECT message_id AS messageId, reason FROM claude_fenced_sources ORDER BY message_id"),
      lifecycle: rows("SELECT state, reason FROM managed_enrollment_lifecycle ORDER BY rowid"),
    };
  } finally {
    db.close();
  }
}
const rawEvent = (messageId, text, { chat = "oc_dm", actor = "FAKE-OWNER", createdAt, eventId } = {}) => ({
  event_id: eventId ?? "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: actor } },
  message: {
    message_id: messageId,
    chat_id: chat,
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
    ...(createdAt === undefined ? {} : { create_time: wireTime(createdAt) }),
  },
});
const runtimeHeld = (active) => active.instance.runtime.claudeTargetHeld("p");

async function managed(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-identity-entry-")));
  const legacy = [],
    gates = [],
    steps = [],
    diagnostics = [];
  const restSends = [];
  const model = await localModel(reply);
  const f = await fixture(t, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    onRestClient(client) {
      const create = client.im.message.create;
      client.im.message.create = (request) => {
        restSends.push(request);
        return create(request);
      };
    },
  });
  const store = await f.seed();
  const anchor = anchorFor("p", "oc_dm", "FAKE-APP", "FAKE-OWNER");
  await closePilot(store, anchor, join(base, "workspace"));
  t.after(() => model.close());
  const ledgerFile = join(f.domain.actualRoot, "managed-claude.sqlite");
  const activate = async (claude, { p = [] } = {}) => {
    gates.push(new Int32Array(new SharedArrayBuffer(64)));
    steps.push(p);
    const before = f.callbacks.length;
    // Diagnostics are per activation; capture() appends to the same list.
    diagnostics.length = 0;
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
        ...(claude ? { managedClaudeRouting: claude } : {}),
      },
      {
        native: null,
        orca: {
          workspaces() {
            return [];
          },
          send(project, text) {
            legacy.push({ terminal: project.terminalHandle, text });
            return { status: "input_accepted" };
          },
        },
      },
    );
    f.handle = plugin;
    const originalError = console.error;
    console.error = (...args) => diagnostics.push(args.map(String).join(" "));
    let instance;
    try {
      instance = await plugin.ready;
    } finally {
      console.error = originalError;
    }
    await instance.recovery;
    await eventually(() => f.callbacks.length >= before + 1, "the connection");
    const pg = gates[gates.length - 1];
    let emitted = 0;
    return {
      plugin,
      instance,
      store: instance.store,
      claudeDiagnostic: () => diagnostics.filter((d) => /Claude 私聊/.test(d)).at(-1) ?? null,
      async emit(label) {
        const step = ++emitted;
        Atomics.add(pg, 0, 1);
        Atomics.notify(pg, 0);
        await eventually(
          () => Atomics.load(pg, 4) === step,
          "p ingress " + step + " (" + label + ") acknowledgement",
          120000,
        );
      },
    };
  };
  const close = async (active) => {
    await active.plugin.close();
    f.handle = null;
  };
  const capture = async (fn) => {
    const originalError = console.error;
    console.error = (...args) => diagnostics.push(args.map(String).join(" "));
    try {
      return await fn();
    } finally {
      console.error = originalError;
    }
  };
  return {
    f,
    legacy,
    model,
    anchor,
    ledgerFile,
    activate,
    close,
    capture,
    handler: (name, input) => f.handlers.get(name)(input),
    snapshot: () => f.handlers.get("snapshot")(),
    sendRequests: () => restSends.slice(),
    proposal: (proof) => ({
      projects: [{ projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP", handoff: proof }],
      profile: {
        id: "claude-loopback",
        provider: "claude",
        mode: "fixture",
        executable: claudeExecutable,
        model: "claude-sonnet-4-6",
        contractVersion: "claude-dm-v1",
        contract,
        endpoint: model.endpoint,
      },
    }),
    decide: () => f.handlers.get("decide-owner-pilot-claude-handover")({ projectId: "p" }),
    withdraw: () => f.handlers.get("withdraw-owner-pilot-claude-handover")({ projectId: "p" }),
    proof: (active) => ownerPilotHandoverProof(active.store.snapshot(), "p"),
    ledger: () => ledgerAt(ledgerFile),
    record: (active) => active.store.snapshot().ownerPilotClaudeHandover?.handovers,
  };
}
async function managedChecks(h, active, { model, sends }) {
  await sleep(300);
  assert.equal(h.model.requests.length, model, "model requests");
  assert.equal(h.f.counts.sends, sends, "reply sends");
  assert.equal(active.store.snapshot().worker.status, "ready", "the worker");
}
// The proof-carrying candidate without a record, then its decision.
async function decided(t, h, { createLedger = true, events = [] } = {}) {
  const first = await h.activate(null);
  const proof = h.proof(first);
  await h.close(first);
  const second = await h.activate(h.proposal(proof), { p: events });
  return { proof, second };
}
const notice = (request, code) => {
  assert.equal(request.data.receive_id, "oc_dm");
  assert.match(
    JSON.parse(request.data.content).text,
    new RegExp("^Claude 私聊路由已暂停（" + code + "）："),
  );
};
// REST sends are cumulative across activations of one harness: the notices
// are the suspension texts among them, the others are the route's replies.
const notices = (h) =>
  h.sendRequests().filter((request) => /Claude 私聊路由已暂停/.test(JSON.stringify(request.data.content)));

test(
  "REVIEW-FACT LI-E1 managed entry: the first creation fails, the operator fixes the path — the resumed decision still creates no ledger, the withdrawal is refused with the Core record untouched, across a restart; the old pilot entries stay refused and the anchor chat fenced",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { second } = await decided(t, h, {
      events: [
        rawEvent("om_a", "Remember WORD-li-e1. Reply OK.", { createdAt: future() }),
        rawEvent("om_b", "Remember WORD-li-e1b. Reply OK.", { createdAt: future() }),
        rawEvent("om_c", "Remember WORD-li-e1c. Reply OK.", { createdAt: future() }),
      ],
    });
    await mkdir(h.ledgerFile);
    const decidedEntry = await h.capture(() => h.decide());
    const { routing, ...entry } = decidedEntry;
    assert.deepEqual(routing, { status: "suspended", code: "claude_handover_drain_unconfirmed" });
    assert.equal(runtimeHeld(second), false);
    assert.deepEqual(h.record(second), [entry]);
    assert.match(second.claudeDiagnostic(), /账本无法打开/);
    await second.emit("anchor source: fenced, one notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0, "never the ordinary path");
    notice(h.sendRequests()[0], "claude_handover_drain_unconfirmed");
    // The operator fixes the path.
    await rm(h.ledgerFile, { recursive: true });
    assert.deepEqual(await h.capture(() => h.decide()), decidedEntry, "the resumption keeps its route");
    assert.equal(existsSync(h.ledgerFile), false, "a resumed decision creates no ledger");
    await second.emit("anchor source after the fix: fenced, no second notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(notices(h).length, 1);
    assert.equal(h.legacy.length, 0);
    // The withdrawal is refused before the Core write; nothing is created.
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.equal(runtimeHeld(second), false);
    assert.equal(existsSync(h.ledgerFile), false, "the refusal creates no ledger");
    assert.deepEqual(h.record(second), [entry], "the record is untouched");
    let panel = await h.snapshot();
    assert.equal(panel.ownerPilotStartAvailable, false);
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    await assert.rejects(h.handler("start-owner-pilot", { projectId: "p" }), {
      code: "owner_pilot_handed_over",
    });
    await h.close(second);
    // Across a restart: the same state, no ledger, no exit.
    const third = await h.activate(h.proposal(h.proof({ store: second.store })), {
      p: [rawEvent("om_d", "Remember WORD-li-e1d. Reply OK.", { createdAt: future() })],
    });
    assert.equal(existsSync(h.ledgerFile), false);
    assert.match(third.claudeDiagnostic(), /未装配（claude_handover_drain_unconfirmed）/);
    panel = await h.snapshot();
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    assert.equal(panel.ownerPilotStartAvailable, false);
    await third.emit("anchor source after the restart: fenced, one notice");
    await managedChecks(h, third, { model: 0, sends: 2 });
    assert.equal(h.legacy.length, 0);
    notice(h.sendRequests()[1], "claude_handover_drain_unconfirmed");
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.deepEqual(h.record(third), [entry]);
    assert.equal(existsSync(h.ledgerFile), false);
    await h.close(third);
  },
);

test(
  "REVIEW-FACT LI-E2 managed entry: the route ran and the ledger was deleted — the restart composes nothing and creates nothing, the record alone fences the anchor chat (one notice; the redelivered claim cannot be told apart), another private chat is ordinary, pilot commands stay refused, and the withdrawal is refused with the record untouched",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, second } = await decided(t, h, {
      events: [rawEvent("om_new1", "Remember WORD-li-e2. Reply OK.", { createdAt: future() })],
    });
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    const timely = entry.notBefore + 1000;
    await second.emit("the turn");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    await h.close(second);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    assert.deepEqual(await readFile(h.ledgerFile).then(() => sidecars(h.ledgerFile)), []);
    await rm(h.ledgerFile);
    const third = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-li-e2. Reply OK.", { createdAt: timely, eventId: "evt_again" }),
        rawEvent("om_new2", "Remember WORD-li-e2b. Reply OK.", { createdAt: timely }),
        rawEvent("om_other", "other chat after the deletion", { chat: "oc_other", createdAt: timely }),
        rawEvent("om_cmd", pilotCommand),
      ],
    });
    assert.match(third.claudeDiagnostic(), /未装配（claude_handover_drain_unconfirmed）/);
    assert.equal(existsSync(h.ledgerFile), false, "the restart creates no ledger");
    const panel = await h.snapshot();
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    assert.equal(panel.ownerPilotStartAvailable, false);
    // The redelivered claim: fenced by the record (no ledger can recognise
    // it), and it carries the notice. Counters are cumulative: one turn and
    // one reply happened before the deletion.
    await third.emit("redelivered old claim");
    await managedChecks(h, third, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 0);
    assert.equal(notices(h).length, 1, "one notice so far");
    notice(notices(h)[0], "claude_handover_drain_unconfirmed");
    await third.emit("new anchor source: fenced, no second notice");
    await managedChecks(h, third, { model: 1, sends: 2 });
    assert.equal(notices(h).length, 1);
    assert.equal(h.legacy.length, 0);
    // Another private chat of the project: the ordinary path (anchor-only fence).
    await third.emit("other chat");
    await managedChecks(h, third, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /other chat after the deletion/);
    await third.emit("pilot command");
    await managedChecks(h, third, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 1);
    // A resumed decision composes nothing and creates nothing.
    assert.deepEqual((await h.capture(() => h.decide())).routing, {
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
    });
    assert.equal(existsSync(h.ledgerFile), false);
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.deepEqual(h.record(third), [entry]);
    assert.equal(existsSync(h.ledgerFile), false);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    await h.close(third);
  },
);

test(
  "REVIEW-FACT LI-E3 managed entry: the ledger replaced by a copy after the route ran — refused on restart, the copy untouched, the withdrawal refused; the original file back — composed again and the withdrawal resolves (the legitimate drain)",
  { timeout: 600000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, second } = await decided(t, h, {
      events: [rawEvent("om_new1", "Remember WORD-li-e3. Reply OK.", { createdAt: future() })],
    });
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    const timely = entry.notBefore + 1000;
    await second.emit("the turn");
    await managedChecks(h, second, { model: 1, sends: 1 });
    await h.close(second);
    const aside = join(h.f.domain.actualRoot, "original-ledger.sqlite");
    await rename(h.ledgerFile, aside);
    await copyFile(aside, h.ledgerFile);
    const bytes = await sha256(h.ledgerFile);
    const third = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-li-e3. Reply OK.", { createdAt: timely, eventId: "evt_again" }),
        rawEvent("om_new2", "Remember WORD-li-e3b. Reply OK.", { createdAt: timely }),
      ],
    });
    assert.match(third.claudeDiagnostic(), /未装配（claude_handover_drain_unconfirmed）/);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    // The copy is readable and holds the old claim: the redelivered claim is
    // recognised (retained) and fenced without a notice; the next new anchor
    // source is fenced and carries the one notice.
    await third.emit("redelivered claim on the copy");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(notices(h).length, 0, "a recognised old claim carries no notice");
    assert.equal(h.legacy.length, 0);
    await third.emit("new anchor source: fenced, the one notice");
    await managedChecks(h, third, { model: 1, sends: 2 });
    assert.equal(notices(h).length, 1);
    notice(notices(h)[0], "claude_handover_drain_unconfirmed");
    assert.equal(h.legacy.length, 0);
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.deepEqual(h.record(third), [entry]);
    assert.equal(runtimeHeld(third), false);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    // The refusal itself certified nothing: the certificate row still names
    // the original file, so the inspection keeps refusing. (The suspended
    // route's residual reader opened the copy with the full store constructor,
    // so the file's bytes did change — no row did.)
    assert.equal(identityRows(h.ledgerFile), 1, "the copied certificate row is untouched");
    assert.equal(inspectManagedClaudeLedger(h.ledgerFile), null, "the copy stays unconfirmed");
    assert.throws(() => requireManagedClaudeLedger(h.ledgerFile, { createLedger: true }), drain);
    await h.close(third);
    // The original file back at the path.
    await rm(h.ledgerFile);
    await rename(aside, h.ledgerFile);
    const fourth = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-li-e3. Reply OK.", { createdAt: timely, eventId: "evt_again2" }),
        rawEvent("om_after", "ordinary after the withdrawal", { createdAt: timely }),
      ],
    });
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    const withdrawn = await h.capture(() => h.withdraw());
    assert.ok(withdrawn.withdrawnAt >= entry.decidedAt);
    assert.equal(runtimeHeld(fourth), false);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    await fourth.emit("redelivered claim after the withdrawal");
    await managedChecks(h, fourth, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 0, "an old claim never takes the ordinary path");
    await fourth.emit("ordinary after the withdrawal");
    await managedChecks(h, fourth, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /ordinary after the withdrawal/);
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    await h.close(fourth);
  },
);

test(
  "REVIEW-FACT LI-E4 managed entry (counterexample): the ledger replaced by a copy whose certificate was recomputed — the restart composes with the replacement and the withdrawal resolves on its rows",
  { timeout: 600000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, second } = await decided(t, h, {
      events: [rawEvent("om_new1", "Remember WORD-li-e4. Reply OK.", { createdAt: future() })],
    });
    const { ...entry } = await h.decide();
    const timely = entry.notBefore + 1000;
    await second.emit("the turn");
    await managedChecks(h, second, { model: 1, sends: 1 });
    await h.close(second);
    // The forgery: copy, drop the certificate row, certify the copy in place
    // with the store's own API, move it over the path.
    const aside = join(h.f.domain.actualRoot, "forged-ledger.sqlite");
    await copyFile(h.ledgerFile, aside);
    const db = new DatabaseSync(aside);
    db.exec("DELETE FROM claude_ledger_identity");
    db.close();
    const forge = new ConversationStore(aside, { claudeRouting: true });
    assert.match(forge.certifyClaudeLedgerIdentity(), hex64);
    forge.close();
    await rm(h.ledgerFile);
    await rename(aside, h.ledgerFile);
    const third = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-li-e4. Reply OK.", { createdAt: timely, eventId: "evt_again" }),
        rawEvent("om_after", "ordinary after the withdrawal", { createdAt: timely }),
      ],
    });
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(third.claudeDiagnostic(), null, "no diagnostic: the replacement passed");
    const withdrawn = await h.capture(() => h.withdraw());
    assert.ok(withdrawn.withdrawnAt >= entry.decidedAt);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    await third.emit("redelivered claim on the forgery");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0, "the copied claim is still denied");
    await third.emit("ordinary after the withdrawal");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1);
    await h.close(third);
  },
);

test(
  "REVIEW-FACT LI-E5 managed entry: an old ledger without the certificate — the activation suspends the target without fencing (no record yet) but its residual reader re-creates the empty identity table; the decision is refused at the ledger with its record durable and no certificate written, the withdrawal is refused",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    new ConversationStore(h.ledgerFile, { claudeRouting: true }).close();
    const db = new DatabaseSync(h.ledgerFile);
    db.exec("DROP TABLE claude_ledger_identity");
    db.close();
    assert.equal(identityTable(h.ledgerFile), 0);
    const bytes = await sha256(h.ledgerFile);
    const second = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_a", "Remember WORD-li-e5. Reply OK.", { createdAt: future() })],
    });
    // No record yet: the activation's composition refuses before any ledger
    // is consulted (the handover is not in effect), and fences nothing.
    assert.match(second.claudeDiagnostic(), /Owner pilot Claude handover is not in effect/);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: false,
    });
    // The suspended route's residual reader opened the old ledger with the
    // full store constructor: its schema migration created the (empty) identity
    // table — the file changed, but no certificate row was written and the
    // inspection still refuses.
    assert.notEqual(await sha256(h.ledgerFile), bytes, "the residual open migrated the old ledger's schema");
    assert.equal(identityTable(h.ledgerFile), 1, "the identity table exists after the residual open");
    assert.equal(identityRows(h.ledgerFile), 0, "but no certificate row");
    assert.equal(inspectManagedClaudeLedger(h.ledgerFile), null, "still no certificate");
    const decidedEntry = await h.capture(() => h.decide());
    const { routing, ...entry } = decidedEntry;
    assert.deepEqual(routing, { status: "suspended", code: "claude_handover_drain_unconfirmed" });
    assert.deepEqual(h.record(second), [entry]);
    // The refused decision replaced the route with a new suspended one, whose
    // residual reader opened the file again: the bytes change on every such
    // open (the constructor's write transaction), the certificate never does.
    assert.equal(identityRows(h.ledgerFile), 0, "the decision certified nothing");
    assert.equal(inspectManagedClaudeLedger(h.ledgerFile), null, "no certificate written");
    await second.emit("anchor source: fenced, one notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(notices(h).length, 1);
    notice(notices(h)[0], "claude_handover_drain_unconfirmed");
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.deepEqual(h.record(second), [entry]);
    assert.equal(identityRows(h.ledgerFile), 0, "the refusal certified nothing");
    assert.equal(inspectManagedClaudeLedger(h.ledgerFile), null, "the refusal left the ledger unconfirmed");
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    await h.close(second);
  },
);

test(
  "REVIEW-FACT LI-E6 managed entry: a refused withdrawal on a composed route retires the route — the anchor chat is fenced with one notice until a resumed decision recomposes; then the withdrawal resolves once the live row settles",
  { timeout: 600000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, second } = await decided(t, h, {
      events: [
        rawEvent("om_new1", "Remember WORD-li-e6. Reply OK.", { createdAt: future() }),
        rawEvent("om_new2", "Remember WORD-li-e6b. Reply OK.", { createdAt: future() }),
        rawEvent("om_after", "Remember WORD-li-e6c. Reply OK.", { createdAt: future() }),
        rawEvent("om_final", "ordinary after the withdrawal", { createdAt: future() }),
      ],
    });
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    await second.emit("the turn");
    await managedChecks(h, second, { model: 1, sends: 1 });
    // A live row the route does not own (an old enrollment's session on a
    // channel it never registered): the audit cannot confirm the drain.
    insertLiveSession(h.ledgerFile, { id: "s_side", channel: "dm:oc_side", register: true });
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.equal(runtimeHeld(second), false);
    assert.deepEqual(h.record(second), [entry], "the record is untouched");
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    await second.emit("anchor source after the refusal: fenced, one notice");
    await managedChecks(h, second, { model: 1, sends: 2 });
    assert.equal(notices(h).length, 1);
    notice(notices(h)[0], "claude_handover_drain_unconfirmed");
    assert.equal(h.legacy.length, 0);
    // The resumption recomposes on the same certified file — but the refused
    // withdrawal revoked the project's enrollment (retire is irreversible),
    // and the recomposition re-uses that enrollment: the next source is
    // claimed and ignored, no turn (the S4 shape of the routing review).
    assert.deepEqual((await h.capture(() => h.decide())).routing, { status: "composed" });
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    await second.emit("anchor source after the resumption: claimed, ignored");
    await managedChecks(h, second, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 0, "claimed, never the ordinary path");
    assert.deepEqual(h.ledger().claims, ["om_after", "om_new1"]);
    assert.deepEqual(h.ledger().turns, ["completed"], "no second turn");
    assert.ok(
      h.ledger().lifecycle.some((row) => row.state === "revoked"),
      "the enrollment's revoked lifecycle row",
    );
    // Still live (the side row): refused again — and again the route is
    // retired and replaced by a suspended one, which has no withdrawal at all.
    await assert.rejects(h.capture(() => h.withdraw()), drain);
    assert.deepEqual(h.record(second), [entry]);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_drain_unconfirmed",
      fenced: true,
    });
    await assert.rejects(h.capture(() => h.withdraw()), drain, "a suspended route cannot withdraw");
    // The operator settles the foreign row: the audit now reads drained, and
    // a resumed decision recomposes so that the withdrawal can resolve.
    settleSession(h.ledgerFile);
    assert.deepEqual(drainStateOf(h.ledgerFile), { status: "drained", counts: {
      activeSessions: 0, unsettledTurns: 0, activeLaunches: 0, unexitedProcesses: 0, reservations: 0, pendingOutbox: 0,
    } });
    assert.deepEqual((await h.capture(() => h.decide())).routing, { status: "composed" });
    assert.ok((await h.withdraw()).withdrawnAt >= entry.decidedAt);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    await second.emit("ordinary after the withdrawal");
    await managedChecks(h, second, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 1);
    await h.close(second);
  },
);

test(
  "REVIEW-FACT LI-E7 managed entry: the legitimate drain on a live route — the withdrawal resolves in the same instance, the pilot start is offered again, old claims stay denied and the anchor chat is ordinary again",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { second } = await decided(t, h, {
      events: [
        rawEvent("om_new1", "Remember WORD-li-e7. Reply OK.", { createdAt: future() }),
        rawEvent("om_new1", "Remember WORD-li-e7. Reply OK.", { createdAt: future(), eventId: "evt_again" }),
        rawEvent("om_other", "other chat after the withdrawal", { chat: "oc_other", createdAt: future() }),
      ],
    });
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    await second.emit("the turn");
    await managedChecks(h, second, { model: 1, sends: 1 });
    const withdrawn = await h.capture(() => h.withdraw());
    assert.ok(withdrawn.withdrawnAt >= entry.decidedAt);
    assert.equal(runtimeHeld(second), false);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
    await second.emit("redelivered old claim after the withdrawal");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0, "an old claim never takes the ordinary path");
    await second.emit("other chat");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1);
    assert.equal(notices(h).length, 0, "no notice on the legitimate path");
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    await h.close(second);
  },
);
