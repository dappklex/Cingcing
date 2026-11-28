// Comparison matrix for the two Claude handover withdrawal protections
// (coordinator msg_6bd18bf84a55): the same isolated steps on the certificate
// design (d2ecae2) and on the identity-at-open design (86f615a and later).
//
// Entry level only: the real atomic plugin's handlers on the isolated fixture,
// the real Claude Code 2.1.81 CLI against the loopback model, Feishu stand-ins.
// One real turn is served, the instance stops, the ledger at its path is
// replaced / copied / moved / deleted / pre-existing, the instance restarts
// and the trusted withdrawal is attempted. Each case pins the behaviour of the
// design under test and records what happened on a diagnostic line.
// Nothing reaches the live gateway, Feishu or production.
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
} from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  handoverDigest,
  ownerPilotHandoverProof,
} from "../src/managed-owner-pilot-handover.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { openManagedClaudeClaims } from "../src/managed-claude-routing.mjs";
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

// // A claim row the route itself would have written for a served source. The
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
    } catch (error) {
      if (error?.code !== "atomic_owner_busy") throw error;
      // The previous instance of this harness may still hold the state
      // directory's owner lock: wait for it and start again, as an operator
      // would (a harness artefact, not a behaviour under test).
      f.handle = null;
      await sleep(500);
      return activate(claude, { p });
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

// ---------------------------------------------------------------------------
// Comparison matrix (coordinator msg_6bd18bf84a55): the same isolated steps on
// both withdrawal-protection designs. CERT = the certificate inside the ledger
// (d2ecae2); otherwise the identity the running instance observed when it
// opened the file (86f615a and later). A FACT pins each design's behaviour;
// the recorded line carries what actually happened.
// ---------------------------------------------------------------------------
const CERT = typeof ConversationStore.prototype.certifyClaudeLedgerIdentity === "function";
// 9df8aed (plan item ③): Core records the ledger's physical identity in its own
// record (state.json `claudeLedger`) and lets a reader trust the path only
// while the file there is the one Core fixed; anything else at a registered
// path is refused by name (`_replaced`, `_blocked`, `_pending`) and nothing
// composes on it — the route suspends, fenced by the record.
const CORE = /export async function ensureClaudeLedger/.test(
  readFileSync(new URL("../src/managed-claude-ledger.mjs", import.meta.url), "utf8"),
);
const DESIGN = CORE ? "core-recorded-identity" : CERT ? "certificate-in-ledger" : "identity-at-open";
// b9c681d (③b): with a registered path no reader may open, the ordinary entry
// keeps every private source of the record-named project off the ordinary path
// on the record alone (a residual that reads nothing) — until then they fell
// through, another private chat of the project included.
const RECORD_ONLY = CORE && /record-only/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// aa9b110 (plan item ②): the withdrawal stops the sessions of the binding,
// then settles from the ledger — and refuses while a launch of the ledger is
// not stopped or a reply's send ended unknown. The file's identity is still
// whatever is at the path when the instance opened it (③).
const SETTLE = /export function settleWithdrawnClaudeTurns/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
const outcome = async (fn) => {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { refused: error?.code ?? String(error?.message ?? error) };
  }
};
// Another valid SQLite ledger: the store's own schema, nothing in it.
const freshLedger = (file) => {
  const store = new ConversationStore(file, { claudeRouting: true });
  store.close();
};
const ledgerFacts = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table'")
      .get().n;
    const quickCheck = db.prepare("PRAGMA quick_check").get().quick_check;
    let pRows = 0;
    for (const table of ["claude_dm_sources", "conversations"])
      pRows += db.prepare(`SELECT count(*) n FROM ${table} WHERE project='p'`).get().n;
    return { tables, quickCheck, pRows };
  } finally {
    db.close();
  }
};
const removeLedger = async (file) => {
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    await rm(file + suffix, { force: true });
};
// One real turn on the composed route, then a clean stop; the original file
// is moved aside so that another file can take its path.
async function servedAndStopped(t, h, label) {
  const { proof, second } = await decided(t, h, {
    events: [rawEvent("om_" + label, `Remember WORD-${label}. Reply OK.`, { createdAt: future() })],
  });
  const { routing } = await h.decide();
  assert.equal(routing.status, "composed", "the decision composes on a live route");
  await second.emit("the turn");
  await managedChecks(h, second, { model: 1, sends: 1 });
  const served = h.ledger();
  await h.close(second);
  const original = h.ledgerFile + ".original";
  await rename(h.ledgerFile, original);
  return { proof, served, original };
}
// The original file is not drained: its launch is active again and a live
// owned session remains (the shape a crash or a kill leaves behind).
const makeUndrained = (file) => {
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE managed_launches SET state='active' WHERE state='stopped'");
    // A live owned session on a side channel the live route never created.
    insertLiveSession(file, { channel: "dm:oc_side", register: true });
  } finally {
    db.close();
  }
};
// The launch rows as the suspended withdrawal's gate reads them.
const launchFacts = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const cols = (table) =>
      db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map((r) => r.name);
    return {
      launchColumns: cols("managed_launches"),
      launches: db.prepare("SELECT * FROM managed_launches").all().map((r) => ({ ...r })),
      enrollments: db.prepare("SELECT * FROM managed_enrollments").all().map((r) => ({ ...r })),
      conversations: db.prepare("SELECT id, project, channel, agent FROM conversations").all(),
      notStopped: db
        .prepare(
          `SELECT l.id, l.state FROM managed_launches l
           JOIN managed_enrollments e ON e.id = l.enrollment
           JOIN conversations c ON c.id = e.conversation
           WHERE c.project = ? AND l.state != 'stopped' ORDER BY l.id`,
        )
        .all("p"),
    };
  } finally {
    db.close();
  }
};
const recordLine = (t, facts) => t.diagnostic("MATRIX " + JSON.stringify({ design: DESIGN, ...facts }));

test(
  `REVIEW-MATRIX MX1 (${DESIGN}): one real turn served, stopped, the ledger replaced by another valid SQLite — restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx1");
    assert.deepEqual(served.turns, ["completed"]);
    freshLedger(h.ledgerFile);
    const replacement = ledgerFacts(h.ledgerFile);
    const replacementDigest = await sha256(h.ledgerFile);
    const third = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_other", "other chat while replaced", { chat: "oc_other", createdAt: future() })],
    });
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    await third.emit("other chat");
    await sleep(300);
    const otherChatOrdinary = h.legacy.length;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    const replacementUntouched = (await sha256(h.ledgerFile)) === replacementDigest;
    recordLine(t, { case: "MX1", served, replacement, routing, otherChatOrdinary, withdrawn, after, replacementUntouched });
    assert.equal(
      otherChatOrdinary,
      RECORD_ONLY ? 0 : 1,
      RECORD_ONLY
        ? "b9c681d: the record-named project's private sources stay off the ordinary path, its other private chats included"
        : "another private chat keeps the ordinary path",
    );
    if (CORE) {
      assert.equal(routing.status, "suspended", "nothing composes on a file Core did not fix");
      assert.equal(routing.code, "claude_handover_ledger_replaced");
      assert.equal(routing.fenced, true);
      assert.equal(withdrawn.refused, "claude_handover_ledger_replaced", "the withdrawal names the replacement");
      assert.equal(after.startAvailable, false);
      assert.equal(after.records, 1, "the record stays");
      assert.ok(replacementUntouched, "the refused file is not a byte changed");
      assert.equal(h.model.requests.length, 1, "no turn on the replacement");
    } else if (CERT) {
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed");
      assert.equal(after.startAvailable, false);
      assert.equal(after.records, 1);
      assert.equal(routing.status, "suspended");
    } else {
      assert.ok(withdrawn.ok, "the replacement is drained, so the withdrawal resolves on it");
      assert.equal(after.startAvailable, true);
      assert.equal(after.records, 1, "the entry stays, withdrawn");
      assert.equal(routing.status, "composed");
    }
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX2 (${DESIGN}): one real turn served, stopped, the ledger replaced by a byte-identical copy — restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx2");
    await copyFile(original, h.ledgerFile);
    const same = (await sha256(original)) === (await sha256(h.ledgerFile));
    const copyDigest = await sha256(h.ledgerFile);
    const third = await h.activate(h.proposal(proof));
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    const copyUntouched = (await sha256(h.ledgerFile)) === copyDigest;
    recordLine(t, { case: "MX2", served, byteIdentical: same, routing, withdrawn, after, copyUntouched });
    assert.ok(same);
    if (CORE) {
      // A byte-identical copy is another file: Core's identity is physical.
      assert.equal(routing.status, "suspended");
      assert.equal(routing.code, "claude_handover_ledger_replaced");
      assert.equal(routing.fenced, true);
      assert.equal(withdrawn.refused, "claude_handover_ledger_replaced");
      assert.equal(after.startAvailable, false);
      assert.ok(copyUntouched, "the refused copy is not a byte changed");
    } else if (CERT) {
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed");
      assert.equal(after.startAvailable, false);
      assert.equal(routing.status, "suspended");
    } else {
      assert.ok(withdrawn.ok, "the copy is taken for the original: its rows are drained");
      assert.equal(after.startAvailable, true);
      assert.equal(routing.status, "composed");
    }
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX3 control (${DESIGN}): one real turn served, stopped, the original moved aside and back — restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx3");
    await rename(original, h.ledgerFile);
    const third = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_after", "anchor chat after the withdrawal", { createdAt: future() })],
    });
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      handover: (await h.snapshot()).ownerPilotClaudeHandover,
    };
    await third.emit("after the withdrawal");
    await sleep(300);
    const anchorOrdinaryAgain = h.legacy.length;
    recordLine(t, { case: "MX3", served, routing, withdrawn, after, anchorOrdinaryAgain });
    assert.ok(withdrawn.ok, "the original ledger is drained: the withdrawal resolves");
    assert.equal(after.startAvailable, true);
    assert.equal(after.handover, undefined);
    assert.equal(anchorOrdinaryAgain, 1, "the anchor chat is ordinary again");
    assert.equal(h.model.requests.length, 1, "no second turn");
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX4 (${DESIGN}): first decision, no ledger ever (the executable absent) — restart, withdraw; then the exit with a real executable`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const absent = { ...h.proposal(proof), profile: { ...h.proposal(proof).profile, executable: h.ledgerFile + ".absent" } };
    const second = await h.activate(absent);
    const decided = await outcome(h.decide);
    const ledgerCreated = existsSync(h.ledgerFile);
    await h.close(second);
    const third = await h.activate(absent);
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const whileAbsent = await h.capture(() => outcome(h.withdraw));
    const held = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    await h.close(third);
    const fourth = await h.activate(h.proposal(proof));
    const exitRouting = (await h.snapshot()).ownerPilotClaudeRouting;
    const exit = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(fourth)?.length,
    };
    recordLine(t, { case: "MX4", decided, ledgerCreated, routing, whileAbsent, held, exitRouting, exit, after });
    assert.equal(ledgerCreated, false, "nothing ran and nothing was created");
    assert.equal(whileAbsent.refused, "claude_handover_drain_unconfirmed");
    assert.equal(held.startAvailable, false);
    assert.equal(held.records, 1);
    if (CERT) {
      // No exit: the resumed decision may not create the ledger, the route stays
      // suspended and the withdrawal keeps refusing (LI-E1).
      assert.equal(exit.refused, "claude_handover_drain_unconfirmed");
      assert.equal(after.startAvailable, false);
      assert.equal(exitRouting.status, "suspended");
    } else {
      assert.ok(exit.ok, "the restart composes on a fresh ledger and the withdrawal resolves");
      assert.equal(after.startAvailable, true);
      assert.equal(exitRouting.status, "composed");
    }
    await h.close(fourth);
  },
);

test(
  `REVIEW-MATRIX MX5 (${DESIGN}): one real turn served, stopped, the ledger deleted — restart with a real executable, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served } = await servedAndStopped(t, h, "mx5");
    await removeLedger(h.ledgerFile);
    await rm(h.ledgerFile + ".original", { force: true });
    const third = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_after", "anchor chat after the deletion", { createdAt: future() })],
    });
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const created = existsSync(h.ledgerFile);
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    await third.emit("after the deletion");
    await sleep(300);
    const anchorOrdinaryAgain = h.legacy.length;
    recordLine(t, { case: "MX5", served, routing, created, withdrawn, after, anchorOrdinaryAgain });
    if (CORE) {
      // The fixed file is gone: Core's record still names it, so the path is
      // refused as replaced — nothing is created in its place and the anchor
      // chat stays fenced; the record stays until an authorized recovery.
      assert.equal(routing.status, "suspended");
      assert.equal(routing.code, "claude_handover_ledger_replaced");
      assert.equal(routing.fenced, true);
      assert.equal(created, false, "nothing is created in its place");
      assert.equal(withdrawn.refused, "claude_handover_ledger_replaced");
      assert.equal(after.startAvailable, false);
      assert.equal(after.records, 1, "the record stays");
      assert.equal(anchorOrdinaryAgain, 0, "the anchor chat stays fenced");
    } else if (CERT) {
      assert.equal(created, false, "the resumed state creates nothing");
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed");
      assert.equal(after.startAvailable, false);
      assert.equal(anchorOrdinaryAgain, 0, "the anchor chat stays fenced");
    } else {
      // The deletion is not visible: the restart creates an empty ledger, which
      // is drained, so the withdrawal resolves and the record is gone.
      assert.ok(created, "the restart creates a new empty ledger");
      assert.ok(withdrawn.ok, "the new empty ledger passes for the original");
      assert.equal(after.startAvailable, true);
      assert.equal(anchorOrdinaryAgain, 1, "the anchor chat is ordinary again");
    }
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX6 (${DESIGN}): an old ledger without any evidence of this handover — decide, restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    freshLedger(h.ledgerFile);
    {
      // Rows of an older route for another project: schema and integrity fine.
      const db = new DatabaseSync(h.ledgerFile);
      try {
        db.exec(`
          INSERT INTO agents(project,id) VALUES('q','claude');
          INSERT INTO channels(project,id,kind,main_agent) VALUES('q','dm:oc_q','private','claude');
          INSERT INTO claude_dm_sources(project,channel,message_id,event_id,actor_id,claimed_at)
          VALUES('q','dm:oc_q','om_old','evt_old','ou_owner',1);
        `);
      } finally {
        db.close();
      }
    }
    const before = await sha256(h.ledgerFile);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const second = await h.activate(h.proposal(proof));
    const activationRouting = (await h.snapshot()).ownerPilotClaudeRouting;
    // The digest as the decision finds it: the activation-time route (a site
    // Core knows no ledger at) opened the old ledger as before; what the
    // decision then does to the file is measured from here.
    const atDecision = await sha256(h.ledgerFile);
    const decided = await outcome(h.decide);
    const decidedRouting = (await h.snapshot()).ownerPilotClaudeRouting;
    const certified = CERT ? identityRows(h.ledgerFile) : null;
    const bytesChanged = (await sha256(h.ledgerFile)) !== before;
    const bytesChangedByDecision = (await sha256(h.ledgerFile)) !== atDecision;
    await h.close(second);
    const third = await h.activate(h.proposal(proof));
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    recordLine(t, { case: "MX6", activationRouting, decided, decidedRouting, certified, bytesChanged, bytesChangedByDecision, routing, withdrawn, after });
    assert.ok(bytesChanged, "the old ledger is rewritten by the open (schema migration)");
    if (CORE) {
      // The decision refuses the file Core never verified (`_untrusted`) and
      // records the path as blocked in the same breath; every later
      // composition and the withdrawal name the block (`_blocked`); the
      // refusal itself writes nothing to the file; the record stays.
      assert.equal(decided.ok?.routing?.code, "claude_handover_ledger_untrusted", "resolved suspended, not rejected");
      assert.equal(decidedRouting.status, "suspended");
      assert.equal(decidedRouting.code, "claude_handover_ledger_untrusted");
      assert.equal(decidedRouting.fenced, true);
      assert.equal(bytesChangedByDecision, false, "the refusal writes nothing to the file");
      assert.equal(routing.status, "suspended");
      assert.equal(routing.code, "claude_handover_ledger_blocked");
      assert.equal(withdrawn.refused, "claude_handover_ledger_blocked");
      assert.equal(after.startAvailable, false);
      assert.equal(after.records, 1, "the record stays");
    } else if (CERT) {
      assert.equal(certified, 0, "no certificate is written for the old ledger");
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed");
      assert.equal(after.startAvailable, false);
    } else {
      assert.ok(withdrawn.ok, "the old ledger has no launch of the project: drained");
      assert.equal(after.startAvailable, true);
    }
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX7a (${DESIGN}): the original not drained (an active launch and a live session), in place — restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx7a");
    makeUndrained(original);
    await rename(original, h.ledgerFile);
    const third = await h.activate(h.proposal(proof));
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    recordLine(t, { case: "MX7a", served, launch: launchFacts(h.ledgerFile), routing, withdrawn, after });
    if (CERT) {
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed", "the drain audit counts the launch");
      assert.equal(after.startAvailable, false);
    } else if (SETTLE) {
      // aa9b110: the composed route stops the sessions it owns, then reads
      // the ledger — the launch the crash shape re-activated is not stopped
      // and no controller of this instance owns it: the withdrawal refuses
      // before the record changes; the route and the row stay as they were.
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed", "the launches-not-stopped gate refuses");
      assert.equal(after.startAvailable, false);
      assert.equal(routing.status, "composed", "the route is not retired by a refusal");
      assert.deepEqual(launchFacts(h.ledgerFile).notStopped.map((l) => l.state), ["active"], "the row is not rewritten");
    } else {
      // The composed route stops the live session itself and resolves; its
      // withdrawal never consults the launches-not-stopped gate.
      assert.ok(withdrawn.ok, "the composed route drains the live session and resolves");
      assert.equal(after.startAvailable, true);
    }
    assert.equal(after.records, 1);
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX7b (${DESIGN}): the original not drained, replaced by another valid empty SQLite — restart, withdraw`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx7b");
    makeUndrained(original);
    freshLedger(h.ledgerFile);
    const replacement = ledgerFacts(h.ledgerFile);
    const replacementDigest = await sha256(h.ledgerFile);
    const third = await h.activate(h.proposal(proof));
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const withdrawn = await h.capture(() => outcome(h.withdraw));
    const after = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    const replacementUntouched = (await sha256(h.ledgerFile)) === replacementDigest;
    recordLine(t, { case: "MX7b", served, replacement, routing, withdrawn, after, replacementUntouched });
    if (CORE) {
      // The unstopped launch lived in the original, which is no longer at the
      // path: Core's record still names the original, so the replacement is
      // refused as replaced — the drain is not read from it at all.
      assert.equal(routing.status, "suspended");
      assert.equal(routing.code, "claude_handover_ledger_replaced");
      assert.equal(routing.fenced, true);
      assert.equal(withdrawn.refused, "claude_handover_ledger_replaced");
      assert.equal(after.startAvailable, false);
      assert.equal(after.records, 1, "the record stays");
      assert.ok(replacementUntouched, "the refused replacement is not a byte changed");
    } else if (CERT) {
      assert.equal(withdrawn.refused, "claude_handover_drain_unconfirmed", "the uncertified replacement is refused");
      assert.equal(after.startAvailable, false);
    } else {
      // The unstopped launch lived in the original, which is no longer at the
      // path: the replacement has none, so the withdrawal resolves — unchanged
      // by aa9b110, whose gate reads the replacement (left to ③: the file's
      // identity at open).
      assert.ok(withdrawn.ok, "the replacement hides the unstopped launch");
      assert.equal(after.startAvailable, true);
    }
    await h.close(third);
  },
);

test(
  `REVIEW-MATRIX MX8 (${DESIGN}): one real turn served, stopped, the executable absent at the restart (suspended, ledger readable) — withdraw; then the exit`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const { proof, served, original } = await servedAndStopped(t, h, "mx8");
    await rename(original, h.ledgerFile);
    const absent = {
      ...h.proposal(proof),
      profile: { ...h.proposal(proof).profile, executable: h.ledgerFile + ".absent" },
    };
    const third = await h.activate(absent);
    const routing = (await h.snapshot()).ownerPilotClaudeRouting;
    const whileSuspended = await h.capture(() => outcome(h.withdraw));
    const held = {
      startAvailable: (await h.snapshot()).ownerPilotStartAvailable,
      records: h.record(third)?.length,
    };
    await h.close(third);
    const fourth = await h.activate(h.proposal(proof));
    const exitRouting = (await h.snapshot()).ownerPilotClaudeRouting;
    const exit = await h.capture(() => outcome(h.withdraw));
    recordLine(t, { case: "MX8", served, launch: launchFacts(h.ledgerFile), routing, whileSuspended, held, exitRouting, exit });
    if (CERT) {
      // A suspended route has no withdrawal at all: refused while the
      // executable is absent; the restart that recomposes drains and resolves.
      assert.equal(whileSuspended.refused, "claude_handover_drain_unconfirmed");
      assert.equal(held.startAvailable, false);
      assert.equal(exitRouting.status, "composed");
      assert.ok(exit.ok, "the recomposed route drains the original ledger");
    } else {
      // The suspended route's withdrawal resolves on the readable ledger: the
      // served turn completed and its launch was stopped before the file was
      // moved aside, so aa9b110's settlement finds nothing to settle or refuse.
      assert.ok(whileSuspended.ok, "the suspended route confirms the drain on the readable ledger");
      assert.equal(held.startAvailable, true);
      assert.equal(exit.refused, "owner_pilot_handover_not_in_effect");
    }
    assert.equal(held.records, 1);
    await h.close(fourth);
  },
);
