// Independent entry-level re-verification of the owner-pilot → Claude handover
// (node 4 review; implementer commits 912b94f → 19eef41): the persistent handover
// record Core validates, the trusted decide/withdraw entries and the writer's
// survival of their refusals, the exclusion of a pilot restart, the visible
// suspension of an occupied target after a refused proposal, and the audience at
// both product entries — the ordinary entry (activatePlugin with the
// state-directory selection file → composePlugin) and the managed entry
// (createAtomicPlugin). The pilot's formal close is seeded through Core's own
// transition chain on a temporary Core file; the ingress, the real Claude Code
// 2.1.81 CLI against the loopback model and the Feishu stand-ins are the
// product's. Nothing reaches the live gateway, Feishu or production.
//
// A/B contract: a FACT pins the behaviour of the reviewed revision; a desired
// test (todo) states the expectation and must pass once the todo flag is
// removed.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../src/core.mjs";
import { activatePlugin, createAtomicPlugin } from "../src/main.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotApprovalId, ownerSuccessorApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  ownerPilotHandoverProof,
} from "../src/managed-owner-pilot-handover.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

// The withdrawal-protection design of the tree under test. d2ecae2 (DeepSeek's
// variant, kept apart from the implementer's lineage) certifies the ledger
// file's identity inside the ledger; the Claude lineage (… 86f615a, 6f68d71)
// compares the path's identity with the one the running instance observed at
// open. The cases the two designs settle differently branch on this.
const CERT = typeof ConversationStore.prototype.certifyClaudeLedgerIdentity === "function";
// 6427ce5: a retired handover binding stops its sessions and keeps the
// enrollment (controller.stop(…, true)); until then the stop was durable and
// final. S4R branches on this.
const RETAIN = /controller\.stop\(\{ enrollmentId, reason: "revoked" \}, true\)/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// aa9b110: the trusted withdrawal waits (bounded) for an in-flight turn, stops
// the sessions keeping the enrollment, settles from the ledger what never
// completed or was provably never sent, and refuses — changing nothing — when a
// reply's send ended unknown. WX1–WX3 branch on this.
const SETTLE = /export function settleWithdrawnClaudeTurns/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// 9df8aed (③): Core records the ledger's physical identity and a composition
// whose path holds anything but Core's fixed file is refused with a typed code
// (the route suspended for the named projects alone, nothing written at the
// path; a file Core never verified is recorded as blocked, never lifted).
// SW5 and WX1's refusal line branch on this.
const CORE = /export async function ensureClaudeLedger/.test(
  readFileSync(new URL("../src/managed-claude-ledger.mjs", import.meta.url), "utf8"),
);
// b9c681d: the ordinary entry, finding a registered path no reader may open,
// keeps the record-named projects' private sources off the ordinary path on the
// record alone (a residual that reads nothing) — until then they fell through.
const RECORD_ONLY = /record-only/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// 9df8aed: a read-only audit of unknown deliveries precedes everything in the
// withdrawal — the wait and the stop happen only when nothing is unknown. WX4
// branches on this.
const AUDIT = /settleWithdrawnClaudeTurns\(store, projectId, \{ write: false \}\)/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// 9df8aed: the turn row a refused withdrawal leaves in flight is still
// submitting (its model call is pending); the held model call is awaited
// before any reply is asked for.
const AUDIT_STATUS = "submitting";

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
const eventually = async (probe, what, timeout = 60000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + what);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const outcome = (promise) => promise.then(() => "ok", (error) => error.code ?? error.message);

const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
const profileFor = (endpoint) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable: claudeExecutable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract,
  endpoint,
});
const reply = (body) => {
  const wire = JSON.stringify(body.messages);
  return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
};
// Feishu carries message.create_time as epoch milliseconds in a decimal string.
const wireTime = (ms) => String(ms);
const pilotCommand = "/cingcing-pilot 恢复这次零提交试验";
// The one visible notice a refused composition leaves for an occupied target.
const suspensionNotice = /^Claude 私聊路由已暂停（[^（）]+）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。$/;
const oldEntries = [
  "start-owner-pilot",
  "prepare-owner-pilot-successor",
  "prepare-independent-owner-pilot",
];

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
  scope: {
    projectId: anchor.projectId,
    channelId: "owner-pilot:" + anchor.approvalId,
    agentId: "owner",
  },
  sourceAudience: { externalChatId: anchor.chatId, chatType: "p2p" },
  actorId: anchor.ownerId,
  endpoint: {
    endpointId: anchor.appId,
    appId: anchor.appId,
    brand: "feishu",
    ownerId: anchor.ownerId,
  },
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
// The pilot's one activation as Core itself records a formal close: every step
// is a committed transition the validator checks against the previous state
// (activating → enabled → source pending → admitted with its dispatch →
// blocked/closed). A freshly loaded Core file accepts the same shape.
async function closePilot(
  store,
  anchor,
  workspace,
  { sourceKey = "om_pilot_decision", eventId = "evt_pilot_decision" } = {},
) {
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
      sourceKey,
      eventId,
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
// Read-only view of the route ledger.
function ledgerAt(file) {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  try {
    return {
      claims: rows("SELECT message_id AS messageId FROM claude_dm_sources ORDER BY message_id").map(
        (r) => r.messageId,
      ),
      turns: rows("SELECT status FROM managed_turns ORDER BY input_seq").map((r) => r.status),
      launches: rows("SELECT state FROM managed_launches ORDER BY id").map((r) => r.state),
      fenced: rows(
        "SELECT message_id AS messageId, reason FROM claude_fenced_sources ORDER BY message_id",
      ),
    };
  } finally {
    db.close();
  }
}
// Read-only view of the ledger's enrollments: how many, their lifecycle
// states, and which source keys were dispatched.
function enrollmentRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  try {
    return {
      enrollments: rows("SELECT id FROM managed_enrollments").length,
      lifecycle: rows("SELECT state, reason FROM managed_enrollment_lifecycle ORDER BY enrollment").map(
        (r) => ({ state: r.state, reason: r.reason }),
      ),
      dispatches: rows("SELECT source_key AS sourceKey FROM managed_dispatches ORDER BY id").map(
        (r) => r.sourceKey,
      ),
    };
  } finally {
    db.close();
  }
}

// Read-only view of the ledger's reply deliveries and of what a withdrawal
// settled as never answered (aa9b110's claude_withdrawn_turns; null on a tree
// without the table).
function settlementRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  try {
    return {
      deliveries: rows("SELECT state, attempt_id AS attemptId FROM managed_deliveries ORDER BY rowid").map(
        (r) => ({ state: r.state, attemptId: r.attemptId ?? null }),
      ),
      withdrawn: rows("SELECT 1 FROM sqlite_schema WHERE name='claude_withdrawn_turns'").length
        ? rows(
            "SELECT turn_id AS turnId, kind, source_key AS sourceKey FROM claude_withdrawn_turns ORDER BY turn_id",
          )
        : null,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Core: the persistent exclusion, with a control Core otherwise accepts.
// ---------------------------------------------------------------------------
test(
  "REVIEW-FACT C1 Core exclusion: while the handover is in effect Core refuses every new activation of the anchor project — including a control activation it otherwise accepts — and accepts one again after the trusted withdrawal",
  async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-review-handover-core-")));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, "state.json"));
    await store.load();
    const anchor = anchorFor("p", "oc_dm", "cli_fixture", "ou_owner");
    await closePilot(store, anchor, dir);
    assert.deepEqual(ledgerShape(store), "closed");
    // A Core-valid non-pilot activation of the same project in its own audience.
    const control = (n, chat) => ({
      activationId: "ctl_" + n,
      approvalId: "approval_ctl_" + n,
      approvalRevision: 1,
      scope: { projectId: "p", channelId: "private:" + chat, agentId: "claude" },
      sourceAudience: { externalChatId: chat, chatType: "p2p" },
      actorId: "ou_owner",
      endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
      targetId: "owner",
      profileId: "prof",
      bindingRevision: 0,
      workspaceRealpath: dir,
      profileRevision: 1,
      contractVersion: "cv",
      costApprovalId: "cost",
      state: "activating",
      code: "activation_pending",
      enrollmentId: null,
      sources: [],
    });
    const count = () => store.snapshot().managedRuntimeRoutes.activations.length;
    const routeInvalid = (error) => error.code === "MANAGED_ROUTE_INVALID";
    // The implementer's suite proves the exclusion with a successor activation
    // that Core refuses for its own shape reasons (its channel is not the
    // approval's channel and no successor operation exists): refused here with
    // no handover at all, so that assertion is vacuous.
    await assert.rejects(
      store.transact((s) =>
        s.managedRuntimeRoutes.activations.push({
          ...pilotRoute(anchor, dir, { state: "blocked", code: "closed", enrollmentId: "enr_1" }),
          activationId: "op_2",
          approvalId: ownerSuccessorApprovalId,
          scope: { projectId: "p", channelId: "owner-pilot:x", agentId: "owner" },
          state: "activating",
          code: "activation_pending",
          enrollmentId: null,
          sources: [],
        }),
      ),
      routeInvalid,
    );
    assert.equal(count(), 1);
    // The trusted decision, then the same control is refused. Core keeps
    // activations forever (they never shrink), so the decision is taken over
    // the closed pilot history alone and the control's admission is shown on
    // a second store below.
    await store.transact((s) =>
      decideOwnerPilotHandover(s, { projectId: "p", decidedAt: Date.now(), notBefore: Date.now() }),
    );
    assert.equal(count(), 1);
    await assert.rejects(
      store.transact((s) => s.managedRuntimeRoutes.activations.push(control("b", "oc_b"))),
      routeInvalid,
    );
    assert.equal(count(), 1);
    // After the trusted withdrawal the control is admitted again.
    const { withdrawOwnerPilotHandover } = await import("../src/managed-owner-pilot-handover.mjs");
    await store.transact((s) => withdrawOwnerPilotHandover(s, "p", Date.now()));
    await store.transact((s) => s.managedRuntimeRoutes.activations.push(control("c", "oc_c")));
    assert.equal(count(), 2);
    // A second decision is refused now: the control is not a formally closed
    // pilot history any more (its source list is empty, its state activating).
    await assert.rejects(
      store.transact((s) =>
        decideOwnerPilotHandover(s, { projectId: "p", decidedAt: Date.now(), notBefore: Date.now() }),
      ),
      (error) => error.code === "OWNER_PILOT_ROUTE_NOT_CLOSED",
    );
    // Control for the exclusion: with no handover in effect the same shape is
    // admitted. (The record is withdrawn here, so nothing is in effect.)
    await store.transact((s) => s.managedRuntimeRoutes.activations.push(control("d", "oc_d")));
    assert.equal(count(), 3);
    // And a store that never had a record admits it as well.
    const fresh = new Store(join(dir, "fresh.json"));
    await fresh.load();
    await closePilot(fresh, anchor, dir);
    await fresh.transact((s) => s.managedRuntimeRoutes.activations.push(control("e", "oc_e")));
    assert.equal(fresh.snapshot().managedRuntimeRoutes.activations.length, 2);
  },
);
function ledgerShape(store) {
  const a = store.snapshot().managedRuntimeRoutes.activations[0];
  return a.state === "blocked" && a.code === "closed" && a.sources[0].state === "admitted"
    ? "closed"
    : JSON.stringify(a);
}

// ---------------------------------------------------------------------------
// Ordinary entry: activatePlugin with the state-directory selection file.
// ---------------------------------------------------------------------------
function project(id, name, workspacePath, appId, ownerId, terminal) {
  return createProject({
    id,
    name,
    workspacePath,
    worktreeId: id + "-worktree",
    terminalHandle: id + "-terminal",
    appId,
    ownerId,
    allowedChatIds: [],
    defaultTarget: "dm-agent",
    targets: [
      {
        id: "dm-agent",
        label: "私聊对象",
        workspacePath,
        worktreeId: id + "-dm-worktree",
        terminalHandle: terminal,
        harness: "codex",
      },
    ],
    bootstrapStatus: "delivered",
    introductionEstablished: true,
  });
}
async function ordinary(t, { decide = true, pilot = true } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-review-handover-ordinary-")));
  const model = await localModel(reply);
  const workspace = join(dir, "private");
  await mkdir(workspace);
  const store = new Store(join(dir, "state.json"));
  await store.load();
  await store.transact((s) =>
    s.projects.push(project("p", "Project", workspace, "cli_fixture", "ou_owner", "dm-terminal")),
  );
  const anchor = anchorFor("p", "oc_dm", "cli_fixture", "ou_owner");
  if (pilot) await closePilot(store, anchor, workspace);
  const decidedAt = Date.now();
  if (decide)
    await store.transact((s) =>
      decideOwnerPilotHandover(s, { projectId: "p", decidedAt, notBefore: decidedAt }),
    );
  const proof = pilot ? ownerPilotHandoverProof(store.snapshot(), "p") : null;
  const outbound = [],
    privateInputs = [],
    handlers = new Map(),
    observed = new Map(),
    panelHandlers = new Map();
  const sdk = {
    AppType: { SelfBuild: 0 },
    Client: class {
      constructor({ appId }) {
        this.appId = appId;
      }
      request = async () => ({ code: 0, bot: { open_id: "ou_bot_" + this.appId } });
      im = {
        message: {
          create: async (request) => {
            outbound.push({ ...request, appId: this.appId });
            return { code: 0, data: { message_id: "om_out" + outbound.length } };
          },
        },
      };
    },
    EventDispatcher: class {
      register(map) {
        this.handlers = map;
        return this;
      }
    },
    WSClient: class {
      constructor(options) {
        this.options = options;
      }
      async start({ eventDispatcher }) {
        handlers.set(this.options.appId, eventDispatcher.handlers);
        this.options.onReady();
      }
      close() {}
    },
  };
  const dispose = () => ({ dispose() {} });
  const host = {
    host: {
      has: () => true,
      call: async (name, input) =>
        name === "secrets.get" && input.key === "app:p" ? { value: "fixture-local-only" } : {},
    },
    panels: {
      handle: (name, fn) => (panelHandlers.set(name, fn), dispose()),
      post() {},
    },
    commands: { register: dispose },
    events: { on: dispose },
  };
  const options = {
    stateDirectory: dir,
    orca: {
      send: async (p, text) => {
        privateInputs.push({ terminal: p.terminalHandle, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: (config) =>
      new FeishuConnection({
        ...config,
        sdk,
        onMessage: (event, context) =>
          observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
      }),
  };
  const instances = [];
  // The runtime's ingress as the connection receives it, for canonical events
  // the real parser would never produce (a carried creation time that is not
  // a positive integer).
  const ingress = [];
  const originalFactory = options.connectionFactory;
  options.connectionFactory = (config) => {
    ingress.push(config.onMessage);
    return originalFactory(config);
  };
  const start = async (selection) => {
    await writeFile(join(dir, "claude-routing.json"), JSON.stringify(selection), { mode: 0o600 });
    const instance = await activatePlugin(host, options);
    instances.push(instance);
    await instance.recovery;
    return instance;
  };
  // The next activation of the same state directory (a reload), optionally
  // with the audited switches an entry may pass (the rollback entry's).
  const reopen = async (overrides = {}) => {
    for (const instance of instances.splice(0)) await instance.close();
    const instance = await activatePlugin(host, { ...options, ...overrides });
    instances.push(instance);
    await instance.recovery;
    return instance;
  };
  t.after(async () => {
    for (const instance of instances.splice(0)) await instance.close().catch(() => {});
    await model.close();
    await rm(dir, { recursive: true, force: true });
  });
  const receive = async (
    messageId,
    text,
    { chat = "oc_dm", actor = "ou_owner", eventId = "evt_" + messageId, createdAt } = {},
  ) => {
    observed.delete("cli_fixture");
    handlers.get("cli_fixture")["im.message.receive_v1"](
      {
        event_id: eventId,
        app_id: "cli_fixture",
        sender: { sender_type: "user", sender_id: { open_id: actor } },
        message: {
          message_id: messageId,
          chat_id: chat,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
          ...(createdAt === undefined ? {} : { create_time: wireTime(createdAt) }),
        },
      },
      {},
    );
    await Promise.resolve();
    return observed.get("cli_fixture");
  };
  return {
    dir,
    model,
    decidedAt,
    anchor,
    proof,
    profile: profileFor(model.endpoint),
    outbound,
    privateInputs,
    host,
    options,
    start,
    reopen,
    receive,
    // The panel snapshot the current activation registered.
    snapshot: () => panelHandlers.get("snapshot")(),
    // A canonical event handed straight to the current runtime's ingress.
    canonical: (event) => ingress.at(-1)(event, {}),
    ledger: () => ledgerAt(join(dir, "managed-claude.sqlite")),
    // The pilot state as the next activation will read it from disk.
    pilotState: async () => {
      const reloaded = new Store(join(dir, "state.json"));
      await reloaded.load();
      const s = reloaded.snapshot();
      return {
        anchor: s.ownerPilotLedger,
        activations: s.managedRuntimeRoutes,
        handover: s.ownerPilotClaudeHandover,
      };
    },
  };
}

test(
  `REVIEW-FACT E1 ordinary entry (${CERT ? "d2ecae2" : "3a4777a..6f68d71"}): with the persistent handover in effect and a sealed selection file, ${CERT ? "the ordinary entry composes nothing — only the first trusted decision may create the ledger, so without one the route is suspended (drain unconfirmed): the anchor chat is fenced with one owner notice and no source of it ever turns, another private chat stays ordinary and pilot commands stay refused" : "only a timely unsealed source of the anchor chat turns; another private chat (real-shaped since 15fcc46, or timeless) is served by the ordinary path, while old or timeless anchor sources, sealed pilot sources and pilot commands never reach the model or the reply transport"}`,
  { timeout: 300000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    await h.start({
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff: h.proof }],
      profile: h.profile,
    });
    if (CERT) {
      // d2ecae2: the ordinary entry never creates the ledger (only the first
      // trusted decision may) and a handover binding without a certified
      // ledger composes nothing — the route is suspended, the anchor chat
      // fenced with one notice, no turn ever. Another private chat stays
      // ordinary and pilot commands stay refused (the ordinary path's rule).
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "claude_handover_drain_unconfirmed",
        fenced: true,
      });
      assert.equal(h.ledger(), null, "no ledger");
      assert.equal(
        (await h.receive("om_dm", "Remember WORD-entry1. Reply OK.", { createdAt: Date.now() })).status,
        "ignored",
      );
      await eventually(() => h.outbound.length === 1, "the notice");
      assert.equal(h.outbound[0].data.receive_id, "oc_dm");
      assert.match(
        JSON.parse(h.outbound[0].data.content).text,
        /^Claude 私聊路由已暂停（claude_handover_drain_unconfirmed）：/,
      );
      assert.equal(
        (await h.receive("om_dm2", "Remember WORD-entry2. Reply OK.", { createdAt: Date.now() })).status,
        "ignored",
      );
      assert.equal((await h.receive("om_cmd", pilotCommand)).status, "ignored");
      assert.deepEqual(
        await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
        { status: "received" },
      );
      await sleep(600);
      assert.equal(h.outbound.length, 1, "no second notice");
      assert.equal(h.model.requests.length, 0, "no turn ever");
      assert.equal(h.privateInputs.length, 1, "only the other private chat");
      assert.match(h.privateInputs[0].text, /WORD-other\./);
      assert.equal(h.ledger(), null, "still no ledger");
      return;
    }
    const noClaude = async (label) => {
      await sleep(300);
      assert.deepEqual(h.model.requests, [], label + ": model requests");
      assert.deepEqual(h.outbound, [], label + ": replies");
    };
    // Another private chat of the same owner and application: not this route's
    // (claims() answers false), so the ordinary path serves it — a real-shaped
    // event (13-digit create_time → createdAt) since 15fcc46, which on
    // 912b94f..1d90e4c was swallowed by the ordinary path's field whitelist
    // (E4); and a timeless one as in every entry-level fixture. Both reach the
    // terminal, neither the model.
    assert.deepEqual(
      await h.receive("om_other_timed", "Remember WORD-other-timed. Reply OK.", {
        chat: "oc_other",
        createdAt: Date.now(),
      }),
      { status: "received" },
    );
    await noClaude("other chat, real create_time");
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.privateInputs[0].terminal, "dm-terminal");
    assert.match(h.privateInputs[0].text, /WORD-other-timed\./);
    assert.deepEqual(
      await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
      { status: "received" },
    );
    await noClaude("other chat");
    assert.equal(h.privateInputs.length, 2);
    assert.equal(h.privateInputs[1].terminal, "dm-terminal");
    assert.match(h.privateInputs[1].text, /WORD-other\./);
    // Pilot commands are never claimed by the route (claims() answers false);
    // the ordinary path then refuses them on the anchor project: no terminal
    // input, no turn. Timeless, so the refusal is the pilot rule's own.
    for (const [id, text] of [
      ["om_cmd1", pilotCommand],
      ["om_cmd2", "/cingcing-pilot start trial"],
    ]) {
      assert.deepEqual(await h.receive(id, text), { status: "ignored" }, id);
      await noClaude(id);
    }
    assert.equal(h.privateInputs.length, 2);
    // The pilot's own sealed source, redelivered with its command text: still
    // a pilot command, so the ordinary path refuses it and no fence row is
    // written (the route never saw it).
    assert.deepEqual(
      await h.receive("om_pilot_decision", "/cingcing-pilot start trial", { createdAt: Date.now() }),
      { status: "ignored" },
    );
    await noClaude("sealed pilot source, command text");
    assert.equal(h.privateInputs.length, 2);
    assert.equal(h.ledger().fenced.length, 0);
    // The same sealed identity redelivered as ordinary text with a current
    // time: fenced by identity, never a turn and never the ordinary path.
    assert.deepEqual(
      await h.receive("om_pilot_decision", "Remember WORD-sealed. Reply OK.", {
        createdAt: Date.now(),
        eventId: "evt_sealed_again",
      }),
      { status: "ignored" },
    );
    await noClaude("sealed pilot source, ordinary text");
    assert.equal(h.privateInputs.length, 2);
    assert.deepEqual(h.ledger().fenced, [{ messageId: "om_pilot_decision", reason: "sealed_source" }]);
    // An unrecorded source created before the decision, a source without a
    // creation time, one with a seconds-level time and one with an invalid
    // time: all kept out of this route for good and never handed back.
    for (const [id, createdAt, reason] of [
      ["om_old", h.decidedAt - 60000, "before_handover"],
      ["om_notime", undefined, "missing_time"],
      ["om_seconds", "1764000000", "missing_time"],
      ["om_invalid", "yesterday", "missing_time"],
    ]) {
      assert.deepEqual(
        await h.receive(id, "Remember WORD-" + id + ". Reply OK.", { createdAt }),
        { status: "ignored" },
        id,
      );
      await noClaude(id);
      assert.equal(h.privateInputs.length, 2, id);
      assert.equal(h.ledger().fenced.find((r) => r.messageId === id)?.reason, reason, id);
    }
    assert.deepEqual(h.ledger().claims, []);
    // A timely source of the anchor chat turns exactly once.
    const first = await h.receive("om_new1", "Remember WORD-entry1. Reply OK.", {
      createdAt: Date.now(),
    });
    assert.equal(first.status, "received");
    await eventually(() => h.outbound.length === 1 && h.model.requests.length === 1, "the turn");
    assert.deepEqual(
      h.outbound.map((o) => [o.params.receive_id_type, o.data.receive_id, JSON.parse(o.data.content).text]),
      [["chat_id", "oc_dm", "stored WORD-entry1"]],
    );
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    // Redelivery: a duplicate, never a second turn and never the ordinary path.
    assert.equal(
      (
        await h.receive("om_new1", "Remember WORD-entry1. Reply OK.", {
          createdAt: Date.now(),
          eventId: "evt_again",
        })
      ).status,
      "duplicate",
    );
    await sleep(300);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.privateInputs.length, 2);
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // A second timely source turns on the same route.
    assert.equal(
      (
        await h.receive("om_new2", "Remember WORD-entry2. Reply OK.", {
          createdAt: Date.now(),
        })
      ).status,
      "received",
    );
    await eventually(() => h.outbound.length === 2, "the second turn");
    assert.deepEqual(h.ledger().claims, ["om_new1", "om_new2"]);
    assert.equal(h.privateInputs.length, 2);
  },
);

test(
  `REVIEW-FACT E2 ordinary entry (${CERT ? "d2ecae2" : "3a4777a..6f68d71"}): a selection without a proof, with a proof but no trusted decision, or naming another chat or owner is ${CERT ? "not refused: the activation succeeds with the selection dropped and the route suspended (a stderr diagnostic names the reason), no ledger opens and the pilot state is untouched; with the handover in effect the anchor chat is fenced with one owner notice per activation, without a decision nothing is fenced; the next valid selection suspends the target as well (E1)" : "refused before any ledger opens and leaves the pilot state untouched; the next valid selection activates and turns"}`,
  { timeout: 240000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    const before = await h.pilotState();
    const entry = { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" };
    if (CERT) {
      // d2ecae2 wraps the selection's composition in try/catch: a refused
      // selection no longer fails the activation — the route is suspended
      // with a diagnostic, nothing opens a ledger and the pilot state is
      // untouched. The anchor chat is fenced while the handover is in effect
      // (one notice per activation); without a decision nothing is fenced.
      const lines = [];
      const original = console.error;
      console.error = (...a) => lines.push(a.map(String).join(" "));
      const diagnostic = () => lines.find((l) => /Claude 私聊路由未装配/.test(l)) ?? "";
      try {
        for (const [label, projects, reason] of [
          ["no proof", [entry], /requires an explicit Claude handoff record/],
          [
            "another chat",
            [{ ...entry, chatId: "oc_other", handoff: h.proof }],
            /differs from the owner pilot anchor/,
          ],
          [
            "another owner",
            [{ ...entry, ownerId: "ou_other", handoff: h.proof }],
            /does not match the project/,
          ],
        ]) {
          lines.length = 0;
          const instance = await h.start({ projects, profile: h.profile });
          assert.match(diagnostic(), /未装配（managed_claude_unavailable）/, label);
          assert.match(diagnostic(), reason, label);
          assert.equal(existsSync(join(h.dir, "managed-claude.sqlite")), false, label);
          assert.deepEqual(await h.pilotState(), before, label);
          assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
            projectId: "p",
            status: "suspended",
            code: "managed_claude_unavailable",
            fenced: true,
          });
          assert.equal(
            (await h.receive("om_" + label, "Remember WORD-" + label + ". Reply OK.", { createdAt: Date.now() })).status,
            "ignored",
            label,
          );
          await sleep(300);
          assert.equal(h.privateInputs.length, 0, label + ": never the ordinary path");
          assert.equal(h.model.requests.length, 0, label);
          await instance.close();
        }
        assert.deepEqual(
          h.outbound.map((o) => o.data.receive_id),
          ["oc_dm", "oc_dm", "oc_dm"],
          "one notice per activation, to the anchor chat",
        );
        // A proof of another shape is refused the same way.
        const otherProject = await ordinary(t);
        lines.length = 0;
        const other = await otherProject.start({
          projects: [
            { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff: { ...h.proof, version: 2 } },
          ],
          profile: otherProject.profile,
        });
        assert.match(diagnostic(), /requires an explicit Claude handoff record/);
        assert.equal(existsSync(join(otherProject.dir, "managed-claude.sqlite")), false);
        await other.close();
        // No trusted decision: the proof alone composes nothing — and fences
        // nothing.
        const undecided = await ordinary(t, { decide: false });
        lines.length = 0;
        const undecidedInstance = await undecided.start({
          projects: [{ ...entry, handoff: undecided.proof }],
          profile: undecided.profile,
        });
        assert.match(diagnostic(), /Owner pilot Claude handover is not in effect/);
        assert.equal(existsSync(join(undecided.dir, "managed-claude.sqlite")), false);
        assert.equal((await undecided.pilotState()).handover, undefined);
        assert.deepEqual((await undecided.snapshot()).ownerPilotClaudeRouting, {
          projectId: "p",
          status: "suspended",
          code: "managed_claude_unavailable",
          fenced: false,
        });
        await undecidedInstance.close();
        // The refusals broke nothing durable — but on this lineage the valid
        // selection composes nothing either (E1): no ledger, no turn.
        lines.length = 0;
        await h.start({ projects: [{ ...entry, handoff: h.proof }], profile: h.profile });
        assert.match(diagnostic(), /未装配（claude_handover_drain_unconfirmed）/);
        assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
          projectId: "p",
          status: "suspended",
          code: "claude_handover_drain_unconfirmed",
          fenced: true,
        });
        assert.equal(existsSync(join(h.dir, "managed-claude.sqlite")), false);
        assert.equal(h.model.requests.length, 0);
      } finally {
        console.error = original;
      }
      return;
    }
    const refused = async (label, projects, pattern) => {
      await assert.rejects(h.start({ projects, profile: h.profile }), pattern, label);
      assert.equal(existsSync(join(h.dir, "managed-claude.sqlite")), false, label);
      assert.deepEqual(await h.pilotState(), before, label);
    };
    await refused("no proof", [entry], /explicit Claude handoff record/);
    await refused(
      "another chat",
      [{ ...entry, chatId: "oc_other", handoff: h.proof }],
      /differs from the owner pilot anchor/,
    );
    await refused(
      "another owner",
      [{ ...entry, ownerId: "ou_other", handoff: h.proof }],
      /does not match the project/,
    );
    // A project that is not the anchor's cannot carry a handoff proof at all.
    const otherProject = await ordinary(t);
    await assert.rejects(
      otherProject.start({
        projects: [
          {
            projectId: "p",
            ownerId: "ou_owner",
            appId: "cli_fixture",
            handoff: { ...h.proof, version: 2 },
          },
        ],
        profile: otherProject.profile,
      }),
      /explicit Claude handoff record/,
    );
    assert.equal(existsSync(join(otherProject.dir, "managed-claude.sqlite")), false);
    // No trusted decision: the proof alone does not open the route.
    const undecided = await ordinary(t, { decide: false });
    await assert.rejects(
      undecided.start({
        projects: [{ ...entry, handoff: undecided.proof }],
        profile: undecided.profile,
      }),
      /not in effect/,
    );
    assert.equal(existsSync(join(undecided.dir, "managed-claude.sqlite")), false);
    assert.equal((await undecided.pilotState()).handover, undefined);
    // The refusals broke nothing: the valid selection activates and turns.
    await h.start({ projects: [{ ...entry, handoff: h.proof }], profile: h.profile });
    assert.equal(
      (
        await h.receive("om_after_refusals", "Remember WORD-after. Reply OK.", {
          createdAt: Date.now(),
        })
      ).status,
      "received",
    );
    await eventually(() => h.outbound.length === 1, "the turn after the refusals");
    assert.deepEqual(h.ledger().claims, ["om_after_refusals"]);
  },
);
// E4: the create_time regression is not the handover's. 912b94f adds
// `createdAt` to every canonical event whose message carries Feishu's
// 13-digit create_time (every real message does); the ordinary path's field
// whitelist in runtime.mjs (inboundFields) was not extended, so the ordinary
// path ignored every real-shaped message on every project — with or without a
// pilot, a handover or a Claude route (912b94f..1d90e4c: the former fact test
// expected { status: "ignored" } for the real-shaped message and passed).
// 15fcc46 admits the field and validates it. Pinned here on 15fcc46: the
// real-shaped message is received, stored on disk with its creation time and
// delivered to the terminal; the old shape is unchanged; a carried creation
// time that is not a positive integer is ignored before any lane.
test(
  "REVIEW-FACT E4 ordinary entry, no pilot at all, 15fcc46: a real-shaped Feishu text message (13-digit create_time) is received on a plain project, stored on disk with its creation time and delivered to the terminal; the old shape is still received; a carried creation time that is not a positive integer is ignored",
  { timeout: 120000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t, { pilot: false, decide: false });
    assert.equal(existsSync(join(h.dir, "claude-routing.json")), false);
    const instance = await activatePlugin(h.host, h.options);
    t.after(() => instance.close().catch(() => {}));
    await instance.recovery;
    const state = instance.store.snapshot();
    assert.equal(state.ownerPilotLedger, undefined);
    assert.equal(state.managedRuntimeRoutes, undefined);
    const createdAt = Date.now();
    assert.deepEqual(
      await h.receive("om_real", "Remember WORD-real. Reply OK.", { createdAt }),
      { status: "received" },
    );
    assert.deepEqual(
      await h.receive("om_fixture", "Remember WORD-fixture. Reply OK."),
      { status: "received" },
    );
    // A carried creation time the real parser never produces: refused at the
    // entry, whatever the text.
    for (const [id, bad] of [["om_half", 1.5], ["om_zero", 0], ["om_string", String(createdAt)]]) {
      const parsed = parseFeishuInbound(
        {
          event_id: "evt_" + id,
          sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
          message: {
            message_id: id,
            chat_id: "oc_dm",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "Remember WORD-bad. Reply OK." }),
            create_time: wireTime(createdAt),
          },
        },
        "cli_fixture",
      );
      assert.equal(parsed.createdAt, createdAt);
      assert.deepEqual(await h.canonical({ ...parsed, createdAt: bad }), { status: "ignored" }, String(bad));
    }
    await sleep(300);
    // The terminal input embeds the project's history: the new message is the
    // last WORD block of each input.
    assert.deepEqual(
      h.privateInputs.map((i) => [i.terminal, i.text.match(/WORD-[a-z]+\./g)?.at(-1)]),
      [
        ["dm-terminal", "WORD-real."],
        ["dm-terminal", "WORD-fixture."],
      ],
      "both accepted messages reached the terminal, the refused ones did not",
    );
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.model.requests, []);
    // On disk, as the next activation reads it.
    const onDisk = JSON.parse(readFileSync(join(h.dir, "state.json"), "utf8"));
    assert.deepEqual(
      onDisk.messages
        .filter((m) => m.direction === "inbound")
        .map((m) => [m.source.messageId, m.source.createdAt]),
      [
        ["om_real", createdAt],
        ["om_fixture", undefined],
      ],
    );
    assert.equal(onDisk.events.filter((e) => /om_(half|zero|string)/.test(e.id)).length, 0);
  },
);
// E3 (3a4777a): with the handover decided and no Claude selection sealed, the
// ordinary entry composes no route — but the record alone now fences the
// anchor project's private chat through the suspended route
// (claude_handover_without_route): the owner is told once, the anchor chat
// reaches no terminal and no model, pilot commands stay refused, no ledger is
// created, the record is untouched, and the panel shows the fenced state.
// (19eef41..730c8d8: the ordinary path served both private chats silently;
// 3a4777a..f236424 fenced the whole project.) Since 6f68d71 (M3 narrowed;
// d2ecae2's lineage narrows the same way in suspendedClaudeDisposition) the
// suspension fences the anchor chat alone: another private chat of the project
// is served by the ordinary path — the terminal, never the model, no notice.
test(
  "REVIEW-FACT E3 ordinary entry (3a4777a, narrowed by 6f68d71): with the handover decided and no Claude selection sealed, the record alone fences the anchor chat — the anchor chat's source is ignored with one owner notice, another private chat of the project is served by the ordinary path, pilot commands refused; nothing reaches a model, no ledger is created, the record is untouched and the panel shows the fenced suspension",
  { timeout: 120000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    assert.equal(existsSync(join(h.dir, "claude-routing.json")), false);
    const instance = await activatePlugin(h.host, h.options);
    await instance.recovery;
    t.after(() => instance.close().catch(() => {}));
    assert.equal((await h.receive("om_dm", "Remember WORD-dm. Reply OK.")).status, "ignored");
    await eventually(() => h.outbound.length === 1, "the owner's notice");
    assert.match(
      JSON.parse(h.outbound[0].data.content).text,
      /^Claude 私聊路由已暂停（claude_handover_without_route）：/,
    );
    assert.equal(h.outbound[0].data.receive_id, "oc_dm");
    assert.equal(h.outbound[0].params.receive_id_type, "chat_id");
    // The suspension fences the anchor chat alone: the other private chat of
    // the project keeps the ordinary path — the terminal, never the model —
    // and gets no notice.
    assert.deepEqual(
      await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
      { status: "received" },
    );
    assert.equal((await h.receive("om_cmd", pilotCommand)).status, "ignored");
    await sleep(300);
    assert.equal(h.outbound.length, 1, "no second notice");
    assert.deepEqual(
      h.privateInputs.map((i) => [i.terminal, /WORD-[a-z]+\./.exec(i.text)?.[0]]),
      [["dm-terminal", "WORD-other."]],
      "the other chat's input alone reached a terminal",
    );
    assert.deepEqual(h.model.requests, []);
    assert.equal(existsSync(join(h.dir, "managed-claude.sqlite")), false);
    assert.deepEqual((await h.pilotState()).handover.handovers.length, 1);
    const panel = await h.snapshot();
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_without_route",
      fenced: true,
    });
    // The ordinary panel gains that one key only.
    assert.equal(panel.ownerPilotClaudeHandover, undefined);
    assert.equal(panel.ownerPilotStartAvailable, undefined);
  },
);

// E3b (3a4777a): the rollback entry's switch (730c8d8) still composes no route
// from the residual selection file — but with the record in effect the anchor
// chat is fenced the same way: the old claim stays denied, the new source is
// ignored with one notice, nothing reaches a terminal or a model, the record
// is untouched, and the panel shows the state. (730c8d8: the anchor chat was
// served by the ordinary path again, silently.)
test(
  `REVIEW-FACT E3b ordinary entry, the rollback switch (${CERT ? "d2ecae2" : "3a4777a"}): after a reload with claudeSelectionFile false, the selection file still in place and the handover in effect, ${CERT ? "the record alone fences the anchor chat with one owner notice — never the ordinary path, no model, no ledger (nothing was composed before the rollback either, so there is no old claim to keep denied)" : "the anchor chat's new sources are fenced by the record with one owner notice — never the ordinary path, no model — the old claim stays denied, the record is untouched and the panel shows the fenced suspension"}`,
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    await h.start({
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff: h.proof }],
      profile: h.profile,
    });
    if (CERT) {
      // d2ecae2: the ordinary entry composes nothing before the rollback
      // either (E1) — there is no claim to keep denied. The switch itself
      // behaves the same: the residual selection file composes no route and
      // the record alone fences the anchor chat, telling the owner once.
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "claude_handover_drain_unconfirmed",
        fenced: true,
      });
      await h.reopen({ claudeSelectionFile: false });
      assert.ok(existsSync(join(h.dir, "claude-routing.json")));
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "claude_handover_without_route",
        fenced: true,
      });
      assert.equal(
        (await h.receive("om_dm", "Remember WORD-rollback. Reply OK.", { createdAt: Date.now() })).status,
        "ignored",
      );
      await eventually(() => h.outbound.length === 1, "the owner's notice");
      assert.match(
        JSON.parse(h.outbound[0].data.content).text,
        /^Claude 私聊路由已暂停（claude_handover_without_route）：/,
      );
      assert.equal(
        (await h.receive("om_new", "Remember WORD-after-rollback. Reply OK.", { createdAt: Date.now() })).status,
        "ignored",
      );
      assert.deepEqual(
        await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
        { status: "received" },
      );
      await sleep(300);
      assert.equal(h.outbound.length, 1, "no second notice");
      assert.deepEqual(h.privateInputs.map((i) => i.terminal), ["dm-terminal"]);
      assert.equal(h.model.requests.length, 0);
      assert.equal(h.ledger(), null, "no ledger");
      assert.equal((await h.pilotState()).handover.handovers.length, 1);
      return;
    }
    assert.equal((await h.receive("om_dm", "Remember WORD-rollback. Reply OK.", { createdAt: Date.now() })).status, "received");
    await eventually(() => h.outbound.length === 1 && h.model.requests.length === 1, "the turn");
    await h.reopen({ claudeSelectionFile: false });
    assert.ok(existsSync(join(h.dir, "claude-routing.json")));
    // The claim made before the rollback stays denied — never a turn, never the
    // ordinary path. It is the first fenced delivery of the occupied project,
    // so it carries the route's one notice to the owner (the 94d44a9 rule: a
    // residual claim is claimed, and the suspended route's receive tells the
    // owner once per occupied project, whatever delivery comes first).
    assert.equal(
      (await h.receive("om_dm", "Remember WORD-rollback. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" })).status,
      "ignored",
    );
    await eventually(() => h.outbound.length === 2, "the owner's notice");
    assert.match(
      JSON.parse(h.outbound[1].data.content).text,
      /^Claude 私聊路由已暂停（claude_handover_without_route）：/,
    );
    assert.equal(h.outbound[1].data.receive_id, "oc_dm");
    // A new anchor-chat source: fenced by the record, no second notice.
    assert.equal(
      (await h.receive("om_new", "Remember WORD-after-rollback. Reply OK.", { createdAt: Date.now() })).status,
      "ignored",
    );
    await sleep(100);
    assert.equal(h.outbound.length, 2, "no second notice");
    assert.equal((await h.receive("om_new2", "again, timeless")).status, "ignored");
    await sleep(300);
    assert.equal(h.outbound.length, 2, "no second notice");
    assert.deepEqual(h.privateInputs, []);
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual((await h.ledger()).claims, ["om_dm"]);
    assert.deepEqual((await h.pilotState()).handover.handovers.length, 1);
    const panel = await h.snapshot();
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "claude_handover_without_route",
      fenced: true,
    });
  },
);

// ---------------------------------------------------------------------------
// Managed entry: createAtomicPlugin with the atomic Claude key and the pilot
// configured (the composition that registers the trusted entries).
// ---------------------------------------------------------------------------
async function managed(t, { reply: replyFn = reply, receipts = "fixed" } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-handover-managed-")));
  const legacy = [],
    gates = [],
    steps = [],
    diagnostics = [];
  const site = { stale: false };
  const sends = { refused: 0 };
  const restSends = [];
  // The stand-in answers every send with one fixed receipt, so the second
  // reply of a ledger is a receipt conflict: its delivery ends `uncertain`
  // with an attempt. Real Feishu answers each message with its own id;
  // `receipts: "unique"` stands in for that (aa9b110 refuses a withdrawal
  // over an uncertain delivery, so a fact about clean withdrawals needs it).
  let receipt = 0;
  const model = await localModel(replyFn);
  const f = await fixture(t, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    onRestClient(client) {
      // The isolated REST recorder. A refused send stands for Feishu not
      // accepting the suspension notice.
      const create = client.im.message.create;
      client.im.message.create = async (request) => {
        if (sends.refused > 0) {
          sends.refused--;
          throw new Error("Feishu stand-in refused the send");
        }
        restSends.push(request);
        const response = await create(request);
        return receipts === "unique"
          ? { ...response, data: { message_id: "om_out" + ++receipt } }
          : response;
      };
    },
  });
  const store = await f.seed();
  const anchor = anchorFor("p", "oc_dm", "FAKE-APP", "FAKE-OWNER");
  await closePilot(store, anchor, join(base, "workspace"));
  t.after(() => model.close());
  const ledger = () => ledgerAt(join(f.domain.actualRoot, "managed-claude.sqlite"));
  const activate = async (claude, { p = [] } = {}) => {
    gates.push(new Int32Array(new SharedArrayBuffer(64)));
    steps.push(p);
    const before = f.callbacks.length;
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {
          if (site.stale) throw new Error("pilot site changed");
        },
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
      console.error = originalError;
      throw error;
    }
    console.error = originalError;
    await instance.recovery;
    // The fixture seeds one active project (p): each activation opens exactly
    // one worker connection, so activation n is worker n and owns gate n.
    await eventually(() => f.callbacks.length >= before + 1, "the connection");
    const pg = gates[gates.length - 1];
    let emitted = 0;
    return {
      plugin,
      instance,
      store: instance.store,
      claudeDiagnostic: () => diagnostics.filter((d) => /Claude 私聊/.test(d)).at(-1) ?? null,
      // Every Claude diagnostic so far, in order (a call may log several).
      claudeDiagnostics: () => diagnostics.filter((d) => /Claude 私聊/.test(d)),
      // Steps are released in order; the acknowledgement proves the ingress
      // callback settled, whatever it decided.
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
    // close() runs the writer's drain: a refused decision must never have
    // left it unconfirmed (that would reject here).
    await active.plugin.close();
    f.handle = null;
  };
  // A diagnostic a handler logs outside the activation window is captured
  // only while the given call is in flight.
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
    anchor,
    model,
    legacy,
    f,
    site,
    sends,
    ledger,
    activate,
    close,
    capture,
    handler: (name, input) => f.handlers.get(name)(input),
    snapshot: () => f.handlers.get("snapshot")(),
    sendRequests: () => restSends.slice(),
    proposal: (proof, extra = {}) => ({
      projects: [{ projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP", handoff: proof, ...extra }],
      profile: profileFor(model.endpoint),
    }),
    decide: () => f.handlers.get("decide-owner-pilot-claude-handover")({ projectId: "p" }),
    withdraw: () => f.handlers.get("withdraw-owner-pilot-claude-handover")({ projectId: "p" }),
    proof: (active) => ownerPilotHandoverProof(active.store.snapshot(), "p"),
    settlement: () => settlementRows(join(f.domain.actualRoot, "managed-claude.sqlite")),
  };
}
// A raw Feishu event as the isolated connection stand-in delivers it.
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
// The runtime's handover boundary for the anchor project (94d44a9): held
// while the trusted decision or withdrawal of this project is in progress.
const runtimeHeld = (active) => active.instance.runtime.claudeTargetHeld("p");
// Assertions shared by the managed-entry ingress tests.
async function managedChecks(h, active, { model, sends }) {
  await sleep(300);
  assert.equal(h.model.requests.length, model, "model requests");
  assert.equal(h.f.counts.sends, sends, "reply sends");
  assert.equal(active.store.snapshot().worker.status, "ready", "the worker");
}

test(
  "REVIEW-FACT M1 managed entry: with no handover in effect every old pilot entry is callable and fails only for its own reason; the trusted decision is written through Core only from a candidate carrying the sealed handoff (94d44a9: a candidate without it is refused before anything is held or written) and read back; while in effect the panel offers no pilot start and every start entry refuses with one code, before and after a restart; every refusal leaves the writer intact and the trusted withdrawal lifts it",
  { timeout: 240000 },
  async (t) => {
    const h = await managed(t);
    const first = await h.activate(null);
    const before = await h.snapshot();
    assert.equal(before.ownerPilotStartAvailable, true);
    assert.equal(before.ownerPilotClaudeHandover, undefined);
    // 19eef41: the pilot entries used to read a route variable that did not
    // exist in their scope (a ReferenceError whenever no handover was in
    // effect — the production normal). They must be callable and refuse only
    // for their own reason: no context service is composed here.
    for (const name of oldEntries)
      await assert.rejects(
        h.handler(name, { projectId: "p" }),
        (error) => error.code === "atomic_managed_unavailable",
        name,
      );
    await assert.rejects(
      h.handler("withdraw-owner-pilot-claude-handover", { projectId: "p" }),
      (error) => error.code === "owner_pilot_handover_not_in_effect",
    );
    // 94d44a9: the decision composes the route itself, so it is refused unless
    // the running candidate carries the sealed handoff — before any write.
    await assert.rejects(h.decide(), (error) => error.code === "OWNER_PILOT_HANDOVER_NOT_CARRIED");
    assert.equal(first.store.snapshot().ownerPilotClaudeHandover, undefined);
    assert.equal(runtimeHeld(first), false);
    const proof = h.proof(first);
    await h.close(first);
    const carrier = await h.activate(h.proposal(proof));
    // Untrusted or malformed decisions change nothing, and none of them is a
    // failed write: the next decision commits.
    h.site.stale = true;
    await assert.rejects(h.decide(), /pilot site changed/);
    h.site.stale = false;
    assert.equal(runtimeHeld(carrier), false, "a refused decision releases the boundary");
    assert.equal(carrier.store.snapshot().ownerPilotClaudeHandover, undefined);
    await assert.rejects(
      h.handler("decide-owner-pilot-claude-handover", {}),
      (error) => error.code === "atomic_managed_unavailable",
    );
    await assert.rejects(
      h.handler("decide-owner-pilot-claude-handover", { projectId: "q" }),
      (error) => error.code === "owner_pilot_handover_project_mismatch",
    );
    // The decision: persisted first, then the route composed in this instance.
    const decided = await h.decide();
    const { routing, ...entry } = decided;
    assert.deepEqual(routing, { status: "composed" });
    assert.equal(runtimeHeld(carrier), false);
    assert.equal(entry.decidedAt, entry.notBefore);
    assert.deepEqual(entry, {
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
      anchorDigest: proof.anchorDigest,
      activationsDigest: proof.activationsDigest,
    });
    assert.deepEqual(carrier.store.snapshot().ownerPilotClaudeHandover, {
      version: 1,
      projectId: "p",
      handovers: [entry],
    });
    const during = await h.snapshot();
    assert.equal(during.ownerPilotStartAvailable, false);
    assert.deepEqual(during.ownerPilotClaudeHandover, {
      projectId: "p",
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
    });
    assert.deepEqual(during.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    // A second decision with the same carried handoff is idempotent on
    // 94d44a9 (SW2); one whose carried handoff is another is refused by the
    // entry, outside the write. Every pilot start entry refuses, with a
    // readable code.
    for (const name of oldEntries)
      await assert.rejects(h.handler(name, { projectId: "p" }), (error) => {
        assert.equal(error.code, "owner_pilot_handed_over", name);
        assert.equal(error.projectId, "p", name);
        return true;
      }, name);
    assert.equal(carrier.store.snapshot().managedRuntimeRoutes.activations.length, 1);
    await h.close(carrier);
    // Restart: the record is persistent state; the exclusion holds at once.
    const restarted = await h.activate(h.proposal(proof));
    const afterRestart = await h.snapshot();
    assert.equal(afterRestart.ownerPilotStartAvailable, false);
    assert.deepEqual(afterRestart.ownerPilotClaudeHandover, during.ownerPilotClaudeHandover);
    assert.deepEqual(afterRestart.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    for (const name of oldEntries)
      await assert.rejects(
        h.handler(name, { projectId: "p" }),
        (error) => error.code === "owner_pilot_handed_over",
        name,
      );
    // The withdrawal is for the anchor project only.
    await assert.rejects(
      h.handler("withdraw-owner-pilot-claude-handover", { projectId: "q" }),
      (error) => error.code === "owner_pilot_handover_not_in_effect",
    );
    await h.withdraw();
    const withdrawn = await h.snapshot();
    assert.equal(withdrawn.ownerPilotStartAvailable, true);
    assert.equal(withdrawn.ownerPilotClaudeHandover, undefined);
    // The instance keeps its (drained) route object and still reports it as
    // composed after the withdrawal: the status describes the route, not the
    // record; the handover field above is the authority.
    assert.deepEqual(withdrawn.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    const kept = restarted.store.snapshot().ownerPilotClaudeHandover.handovers;
    assert.equal(kept.length, 1);
    assert.ok(kept[0].withdrawnAt >= entry.decidedAt);
    await assert.rejects(h.withdraw(), (error) => error.code === "owner_pilot_handover_not_in_effect");
    // The old entries are callable again and refuse no longer for the handover.
    for (const name of oldEntries)
      await assert.rejects(
        h.handler(name, { projectId: "p" }),
        (error) => error.code === "atomic_managed_unavailable",
        name,
      );
    // A later decision appends; the first is history.
    const next = await h.decide();
    const { routing: nextRouting, ...second } = next;
    assert.deepEqual(nextRouting, { status: "composed" });
    assert.ok(second.notBefore > entry.notBefore);
    assert.deepEqual(restarted.store.snapshot().ownerPilotClaudeHandover.handovers, [kept[0], second]);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    await h.close(restarted);
  },
);

test(
  "REVIEW-FACT M2 managed entry: with the handover in effect and the atomic Claude proposal sealed, only a timely unsealed source of the anchor chat turns; the other private chat, pilot commands, sealed, old and timeless sources never reach the model or the reply transport; the trusted withdrawal drains first and new sources then take the ordinary path",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    // 94d44a9: the decision is made from a candidate carrying the sealed
    // handoff and composes the route there (SW2). M2 then restarts with the
    // record in effect: the route composes at activation (M4).
    const carrier = await h.activate(h.proposal(proof));
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    await h.close(carrier);
    const timely = entry.notBefore + 1000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        // Real-shaped (13-digit create_time) vs timeless: see E4 — the
        // ordinary path ignores the former.
        rawEvent("om_other_timed", "Remember WORD-other-timed. Reply OK.", { chat: "oc_other", createdAt: timely }),
        rawEvent("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
        rawEvent("om_cmd", pilotCommand),
        rawEvent("om_pilot_decision", "/cingcing-pilot start trial", { createdAt: timely }),
        rawEvent("om_pilot_decision", "Remember WORD-sealed. Reply OK.", { createdAt: timely, eventId: "evt_sealed_again" }),
        rawEvent("om_old", "Remember WORD-old. Reply OK.", { createdAt: entry.notBefore - 60000 }),
        rawEvent("om_notime", "Remember WORD-notime. Reply OK."),
        rawEvent("om_seconds", "Remember WORD-seconds. Reply OK.", { createdAt: "1764000000" }),
        rawEvent("om_new1", "Remember WORD-entry1. Reply OK.", { createdAt: timely }),
        rawEvent("om_new1", "Remember WORD-entry1. Reply OK.", { createdAt: timely, eventId: "evt_again" }),
        // After the withdrawal.
        rawEvent("om_new1", "Remember WORD-entry1. Reply OK.", { createdAt: timely, eventId: "evt_after" }),
        rawEvent("om_new2", "ordinary after withdrawal"),
        rawEvent("om_new2_timed", "ordinary after withdrawal, real create_time", { createdAt: timely }),
      ],
    });
    assert.deepEqual(h.ledger(), { claims: [], turns: [], launches: [], fenced: [] });
    // Another private chat of the same owner and application: not this route's.
    // Real-shaped: received by the ordinary path since 15fcc46 (E4); it was
    // swallowed on 912b94f..1d90e4c.
    await second.emit("other chat, real create_time");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 1);
    assert.equal(h.legacy[0].terminal, "t");
    assert.match(h.legacy[0].text, /WORD-other-timed\./);
    assert.deepEqual(h.ledger().claims, []);
    // Timeless: the ordinary path handles it, as before the handover.
    await second.emit("other chat");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    assert.equal(h.legacy[1].terminal, "t");
    assert.match(h.legacy[1].text, /WORD-other\./);
    assert.deepEqual(h.ledger().claims, []);
    // Pilot commands: refused by the ordinary path on the anchor project.
    await second.emit("pilot command");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    // The sealed pilot source with its command text: still a pilot command,
    // refused by the ordinary path; the route never sees it.
    await second.emit("sealed pilot source, command text");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    assert.equal(h.ledger().fenced.length, 0);
    // The same sealed identity as ordinary text: fenced by identity.
    await second.emit("sealed pilot source, ordinary text");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    assert.deepEqual(h.ledger().fenced, [{ messageId: "om_pilot_decision", reason: "sealed_source" }]);
    // Old, timeless and seconds-level sources.
    for (const [label, id, reason] of [
      ["old source", "om_old", "before_handover"],
      ["timeless source", "om_notime", "missing_time"],
      ["seconds-level time", "om_seconds", "missing_time"],
    ]) {
      await second.emit(label);
      await managedChecks(h, second, { model: 0, sends: 0 });
      assert.equal(h.legacy.length, 2, label);
      assert.equal(h.ledger().fenced.find((r) => r.messageId === id)?.reason, reason, label);
    }
    assert.deepEqual(h.ledger().claims, []);
    // A timely source of the anchor chat turns exactly once.
    await second.emit("new source");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    assert.equal(h.legacy.length, 2);
    // Redelivery: a duplicate.
    await second.emit("redelivery");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // Trusted withdrawal: the route drains first (the launch stops), then the
    // record is withdrawn.
    await h.withdraw();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    // After the withdrawal a new source takes the ordinary path; the durable
    // claim stays denied and is never a second turn.
    await second.emit("redelivered claim after withdrawal");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 2);
    await second.emit("new source after withdrawal");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 3);
    assert.match(h.legacy[2].text, /ordinary after withdrawal/);
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // The same new source as a real-shaped event: ordinary again (15fcc46;
    // swallowed on 912b94f..1d90e4c, E4), still never a second turn.
    await second.emit("new source after withdrawal, real create_time");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 4);
    assert.match(h.legacy[3].text, /ordinary after withdrawal, real create_time/);
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    await h.close(second);
  },
);

test(
  "REVIEW-FACT M4 managed entry restart: after a restart with the record still in effect, old pilot commands stay refused, old claims stay denied and fenced sources stay fenced; only a genuinely new timely source turns",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    // 94d44a9: the decision is made from a candidate carrying the sealed
    // handoff and composes the route in that same activation (SW2); the timely
    // source carries a future create_time because the fence has no upper bound
    // and the decision's notBefore is unknown before the activation.
    const second = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_new1", "Remember WORD-restart1. Reply OK.", { createdAt: Date.now() + 3_600_000 })],
    });
    const { routing, ...entry } = await h.decide();
    assert.deepEqual(routing, { status: "composed" });
    const timely = entry.notBefore + 1000;
    await second.emit("new source");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    await h.close(second);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    // Restart with the same state and ledger.
    const third = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_cmd_old", pilotCommand, { createdAt: timely }),
        rawEvent("om_decision_old", "/cingcing-pilot start trial", { createdAt: timely }),
        rawEvent("om_new1", "Remember WORD-restart1. Reply OK.", { createdAt: timely, eventId: "evt_restart" }),
        rawEvent("om_old", "Remember WORD-restart-old. Reply OK.", { createdAt: entry.notBefore - 1 }),
        rawEvent("om_new2", "Remember WORD-restart2. Reply OK.", { createdAt: timely }),
      ],
    });
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    await third.emit("old pilot command");
    await managedChecks(h, third, { model: 1, sends: 1 });
    await third.emit("old pilot decision");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0);
    assert.equal(third.store.snapshot().managedRuntimeRoutes.activations.length, 1);
    await third.emit("redelivered claim");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0);
    await third.emit("old source");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0);
    assert.equal(h.ledger().fenced.find((r) => r.messageId === "om_old")?.reason, "before_handover");
    await third.emit("new source");
    await managedChecks(h, third, { model: 2, sends: 2 });
    assert.deepEqual(h.ledger().claims, ["om_new1", "om_new2"]);
    assert.deepEqual(h.ledger().turns, ["completed", "completed"]);
    assert.equal(h.legacy.length, 0);
    await h.close(third);
  },
);

// M3: a refused proposal names verifiable targets. 19eef41 (A2): a named
// target the route occupied before — a handover in effect here — is suspended
// visibly; one it never occupied takes the ordinary path (M5). The suspension
// is fixed at composition: it does not follow the record. 94d44a9 releases it
// with the trusted withdrawal in the same instance (19eef41..4886ef0 kept the
// target fenced until a reload — the former "M3 desired").
test(
  `REVIEW-FACT M3 managed entry (${CERT ? "d2ecae2" : "3a4777a..6f68d71"}): an atomic proposal naming another chat is refused at composition without a ledger row; because the handover is in effect the named anchor project is suspended visibly — the owner is told once, in the anchor chat only, new private sources are fenced (no terminal input, no turn), a stranger's private source is dropped by authorisation before any route sees it, pilot commands are never claimed, an undelivered notice is retried by the next fenced source, the panel shows the suspension; ${CERT ? "the trusted withdrawal refuses (drain unconfirmed) and the record, the fence and the suspended panel stay — across the refusal and a reload" : "the trusted withdrawal releases the target in the same instance (94d44a9) and new sources take the ordinary path without a reload"}`,
  { timeout: 300000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    // 94d44a9: the decision is made from a candidate carrying the sealed
    // handoff and composes the route there (SW2).
    const carrier = await h.activate(h.proposal(proof));
    await h.decide();
    await h.close(carrier);
    h.sends.refused = 1;
    const second = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
      p: [
        rawEvent("om_a", "Remember WORD-suspended. Reply OK."),
        rawEvent("om_b", "Remember WORD-suspended-2. Reply OK."),
        rawEvent("om_c", "Remember WORD-suspended-3. Reply OK."),
        rawEvent("om_stranger", "hello", { chat: "oc_stranger", actor: "ou_stranger" }),
        rawEvent("om_cmd", pilotCommand),
        rawEvent("om_timed", "Remember WORD-suspended-timed. Reply OK.", { createdAt: Date.now() + 1000 }),
        // After the trusted withdrawal.
        rawEvent("om_after", "ordinary after the withdrawal"),
      ],
    });
    assert.match(second.claudeDiagnostic(), /differs from the owner pilot anchor/);
    // The carrier's composition opened the ledger; the refusal adds no row.
    const empty = { claims: [], turns: [], launches: [], fenced: [] };
    assert.deepEqual(h.ledger(), empty);
    assert.equal(h.f.counts.sends, 0);
    // The first owner source: the notice is not accepted — nothing else
    // happens, and the source itself is never executed.
    await second.emit("owner source, notice refused");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.sendRequests().length, 0);
    assert.equal(h.legacy.length, 0);
    // The next fenced source tries again: one notice, to the anchor chat.
    await second.emit("second owner source: the notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.sendRequests().length, 1, "exactly one notice");
    const notice = h.sendRequests()[0];
    assert.equal(notice.params.receive_id_type, "chat_id");
    assert.equal(notice.data.receive_id, "oc_dm", "the notice goes to the anchor chat only");
    assert.match(JSON.parse(notice.data.content).text, suspensionNotice);
    assert.equal(h.legacy.length, 0);
    // No second notice. A stranger's private source is not the route's doing:
    // authorisation (sender = owner) drops it before any route sees it, on
    // every revision — it is neither served nor fenced.
    await second.emit("third owner source: no second notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    await second.emit("stranger's private source");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.sendRequests().length, 1);
    assert.equal(h.sendRequests()[0].data.receive_id, "oc_dm");
    assert.equal(h.legacy.length, 0);
    // The route object answers "suspended", and since 94d44a9 the host's
    // snapshot carries that too (19eef41 exposed only the handover).
    const panel = await h.snapshot();
    assert.equal(panel.ownerPilotStartAvailable, false);
    assert.deepEqual(panel.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: true,
    });
    assert.deepEqual(
      Object.keys(panel).filter((k) => /claude|suspend/i.test(k)),
      ["ownerPilotClaudeHandover", "ownerPilotClaudeRouting"],
    );
    // Pilot commands are never claimed by the suspension: the ordinary path's
    // own pilot rule refuses them (timeless, so the rule's own refusal).
    await second.emit("pilot command while suspended");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    await second.emit("real-shaped owner source");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    assert.deepEqual(h.ledger(), empty, "the suspension fences without writing rows");
    if (CERT) {
      // d2ecae2: the suspended route has no withdrawal that could confirm a
      // drain — the trusted withdrawal refuses before the record changes, the
      // handler replaces the route with an anchor-only suspension of its own
      // code, and nothing in the product ends it: the record, the fence and
      // the suspended panel stay across the refused withdrawal and a reload.
      await assert.rejects(h.capture(() => h.withdraw()), {
        code: "claude_handover_drain_unconfirmed",
      });
      const held = await h.snapshot();
      assert.equal(held.ownerPilotStartAvailable, false);
      assert.deepEqual(held.ownerPilotClaudeHandover, panel.ownerPilotClaudeHandover, "the record stays");
      assert.deepEqual(held.ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "claude_handover_drain_unconfirmed",
        fenced: true,
      });
      assert.equal(runtimeHeld(second), false);
      await second.emit("new source after the refused withdrawal");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 0, "still fenced");
      assert.equal(h.sendRequests().length, 1, "no second notice");
      assert.deepEqual(h.ledger(), empty);
      await h.close(second);
      const locked = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
        p: [rawEvent("om_reload", "ordinary after the reload")],
      });
      assert.match(locked.claudeDiagnostic(), /differs from the owner pilot anchor/);
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "managed_claude_unavailable",
        fenced: true,
      });
      await locked.emit("new source after the reload");
      await managedChecks(h, second, { model: 0, sends: 2 });
      assert.equal(h.legacy.length, 0, "fenced after the reload too");
      await h.close(locked);
      return;
    }
    // The trusted withdrawal ends the record and — 94d44a9 — releases the
    // target in this same instance: the anchor chat is ordinary again at once,
    // no second notice, no row ever written. (19eef41..4886ef0 kept it
    // fenced until a reload.)
    await h.withdraw();
    const withdrawn = await h.snapshot();
    assert.equal(withdrawn.ownerPilotStartAvailable, true);
    assert.equal(withdrawn.ownerPilotClaudeHandover, undefined);
    assert.deepEqual(withdrawn.ownerPilotClaudeRouting, { projectId: "p", status: "unavailable" });
    assert.equal(runtimeHeld(second), false);
    await second.emit("new source after the withdrawal");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /ordinary after the withdrawal/);
    assert.equal(h.sendRequests().length, 1, "no second notice");
    assert.deepEqual(h.ledger(), empty);
    await h.close(second);
    const reloaded = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
      p: [rawEvent("om_reload", "ordinary after the reload")],
    });
    // The proposal still names another chat: refused at composition as before
    // (the audience check precedes the record's), now suspending nothing
    // because no decision is in effect (M5).
    assert.match(reloaded.claudeDiagnostic(), /differs from the owner pilot anchor/);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: false,
    });
    await reloaded.emit("new source after the reload");
    await sleep(300);
    assert.equal(h.legacy.length, 2);
    assert.match(h.legacy[1].text, /ordinary after the reload/);
    assert.equal(h.f.counts.sends, 1);
    await h.close(reloaded);
  },
);

test(
  "REVIEW-FACT M5 managed entry: a refused proposal for a formally closed pilot with no decision in effect names a target the route never occupied — no ledger row, no handover — and the target stays on the ordinary path with no notice; there a real-shaped source is received like a timeless one (15fcc46) and pilot commands are still refused",
  { timeout: 240000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_plain", "Remember WORD-plain. Reply OK."),
        rawEvent("om_plain_timed", "Remember WORD-plain-timed. Reply OK.", { createdAt: Date.now() + 1000 }),
        rawEvent("om_cmd", pilotCommand),
      ],
    });
    assert.match(second.claudeDiagnostic(), /not in effect/);
    assert.equal(h.ledger(), null);
    await second.emit("never occupied, timeless source");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 1);
    assert.equal(h.legacy[0].terminal, "t");
    assert.match(h.legacy[0].text, /WORD-plain\./);
    // Real-shaped: ordinary as well since 15fcc46 (E4); the route is not
    // involved and still owns no ledger.
    await second.emit("never occupied, real-shaped source");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    assert.equal(h.legacy[1].terminal, "t");
    assert.match(h.legacy[1].text, /WORD-plain-timed\./);
    await second.emit("pilot command");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2);
    assert.equal(h.ledger(), null);
    assert.equal(h.sendRequests().length, 0);
    await h.close(second);
  },
);

// M6: the trusted entries against the store's write queue while the live
// route holds a completed turn. Each write re-checks its own draft; a loser
// is an ordinary refusal, never a failed write.
test(
  "REVIEW-FACT M6 managed entry, live route: concurrent trusted clicks — a double decision is idempotent and appends nothing (94d44a9); two withdrawals and a crossing decision commit exactly one withdrawal, refuse the other withdrawal busy at the boundary, and let the crossing decision answer composed for the route being drained; the route drained once, the writer is intact (the next decision commits and composes, close settles), and new sources then take the ordinary path",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-concurrent. Reply OK.", { createdAt: Date.now() + 3_600_000 }),
        rawEvent("om_new2", "ordinary after the crossing"),
      ],
    });
    // 94d44a9: the decision is made from this candidate and composes the route
    // here, in the same activation (SW2).
    const decided = await h.decide();
    const { routing, ...entry } = decided;
    assert.deepEqual(routing, { status: "composed" });
    await second.emit("new source");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // A double decision while in effect: idempotent on 94d44a9 (SW2) — both
    // answer the entry again (1d90e4c refused both "in effect") and nothing
    // is appended.
    assert.deepEqual(await Promise.all([h.decide(), h.decide()]), [decided, decided]);
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
    assert.equal(h.model.requests.length, 1);
    // Two withdrawals and a decision at once. The first withdrawal takes the
    // boundary and the second is refused busy (never a failed write); the
    // crossing decision is not stopped by it — on 94d44a9 the idempotent
    // resume returns before the boundary — and answers "composed" for a route
    // the withdrawal is draining. Exactly one withdrawal commits.
    const crossing = h.decide();
    const crossed = await Promise.all([outcome(h.withdraw()), outcome(h.withdraw()), crossing]);
    assert.deepEqual(crossed.slice(0, 2), ["ok", "claude_handover_busy"]);
    assert.deepEqual(crossed[2], decided);
    assert.equal(runtimeHeld(second), false, "the committed withdrawal released the boundary");
    const after = await h.snapshot();
    assert.equal(after.ownerPilotStartAvailable, true);
    assert.equal(after.ownerPilotClaudeHandover, undefined);
    const handovers = second.store.snapshot().ownerPilotClaudeHandover.handovers;
    assert.equal(handovers.length, 1);
    assert.equal(handovers[0].decidedAt, entry.decidedAt);
    assert.ok(handovers[0].withdrawnAt >= entry.decidedAt);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    // New sources take the ordinary path; the old claim stays denied.
    await second.emit("new source after the crossing");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /ordinary after the crossing/);
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // The writer survived every conflict: the next decision commits as a
    // second entry (and composes the route again), and close() drains cleanly.
    const { routing: nextRouting, ...next } = await h.decide();
    assert.deepEqual(nextRouting, { status: "composed" });
    assert.ok(next.notBefore > entry.notBefore);
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [handovers[0], next]);
    await h.close(second);
  },
);

// SW1 (1d90e4c..4886ef0) recorded that the decision appended in the switch
// stage's activation composed nothing (the owner's next text stayed ordinary
// until a restart). 94d44a9 reverses that in the same scenario, so SW1 is
// history and SW2 is the fact of the current revision.
// SW2: the same-instance trusted switch. One activation carries the
// pre-decision candidate (no inEffect): its composition at activation is
// refused "not in effect" and suspends nothing. Before the trusted decision
// commits, nothing is claimed: the anchor chat is ordinary, no route ledger,
// no model, no notice. After it — in this activation, with no restart — the
// route is the anchor chat's only server, exactly once, while the time fences,
// the pilot refusals and the other private chat stay as they are; a second
// decision with the same carried handoff is idempotent (94d44a9: the entry
// again with routing composed, nothing appended) instead of the 1d90e4c
// refusal. The steps are released in order, so the raw events below are in
// emission order; the timely source carries a future create_time because the
// time fence has no upper bound and the decision's notBefore is unknown before
// the activation.
test(
  "REVIEW-FACT SW2 managed entry, same instance (94d44a9): before the trusted decision nothing is claimed; after it, without a restart, the anchor chat's timely source turns exactly once on the Claude route and never takes the ordinary path again, pilot commands and old entries stay refused, sealed/old/timeless sources stay fenced, the other private chat stays ordinary, a second decision with the same carried handoff is idempotent",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_before", "Remember WORD-before. Reply OK."),
        rawEvent("om_after", "Remember WORD-after. Reply OK.", { createdAt: future }),
        rawEvent("om_after", "Remember WORD-after. Reply OK.", { createdAt: future, eventId: "evt_again" }),
        rawEvent("om_pilot_decision", "Remember WORD-sealed. Reply OK.", { createdAt: future, eventId: "evt_sealed_again" }),
        rawEvent("om_old", "Remember WORD-old. Reply OK.", { createdAt: future - 7_200_000 }),
        rawEvent("om_notime", "Remember WORD-notime. Reply OK."),
        rawEvent("om_cmd", pilotCommand),
        rawEvent("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
      ],
    });
    // (1) Nothing is claimed before the decision commits. The activation-time
    // composition was refused "not in effect" (SW1's surviving observation)
    // and suspended nothing: no route ledger, no notice.
    assert.match(second.claudeDiagnostic(), /not in effect/);
    await second.emit("before the decision");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.deepEqual(h.legacy.map((l) => l.text.match(/WORD-[a-z]+\./)?.[0]), ["WORD-before."]);
    assert.equal(h.ledger(), null);
    assert.equal(h.sendRequests().length, 0);
    assert.equal(runtimeHeld(second), false);
    const decided = await h.decide();
    const { routing, ...entry } = decided;
    assert.deepEqual(routing, { status: "composed" });
    assert.deepEqual(
      (await h.snapshot()).ownerPilotClaudeRouting,
      { projectId: "p", status: "composed" },
    );
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(h.sendRequests().length, 0, "the target was never occupied by another route: no suspension to announce");
    assert.equal(runtimeHeld(second), false, "the boundary is released once the route is attached");
    // (2) Mutual exclusion after the commit, in the same activation.
    await second.emit("timely source after the decision");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1, "the anchor chat no longer takes the ordinary path");
    assert.deepEqual(h.ledger().claims, ["om_after"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    await second.emit("redelivery");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_after"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    for (const [label, id, reason] of [
      ["sealed source", "om_pilot_decision", "sealed_source"],
      ["old source", "om_old", "before_handover"],
      ["timeless source", "om_notime", "missing_time"],
    ]) {
      await second.emit(label);
      await managedChecks(h, second, { model: 1, sends: 1 });
      assert.equal(h.legacy.length, 1, label);
      assert.equal(h.ledger().fenced.find((r) => r.messageId === id)?.reason, reason, label);
    }
    await second.emit("pilot command");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1);
    // The other private chat of the same owner: not this route's, ordinary as
    // before (timeless; a real-shaped one there is E4's business).
    await second.emit("other chat");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 2);
    assert.match(h.legacy[1].text, /WORD-other\./);
    for (const name of oldEntries)
      await assert.rejects(
        h.handler(name, { projectId: "p" }),
        (error) => error.code === "owner_pilot_handed_over",
        name,
      );
    // (3) A second decision with the same carried handoff is idempotent on
    // 94d44a9 (1d90e4c refused it "in effect"): the entry again, routing
    // composed, nothing appended, no boundary taken, no second turn.
    assert.deepEqual(await h.decide(), decided);
    assert.equal(runtimeHeld(second), false);
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_after"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    // The one REST send of the activation is the turn's reply, never a notice.
    assert.deepEqual(
      h.sendRequests().map((r) => [r.data.receive_id, JSON.parse(r.data.content).text]),
      [["oc_dm", "stored WORD-after"]],
    );
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [entry]);
    await h.close(second);
  },
);

// SW3: the decision is persisted first, then its route is composed. When the
// composition fails (here the project's workspace disappears between the
// activation and the decision), the record stays — it is the exclusion — and
// the instance holds a suspended route: the target is fenced, the owner is
// told once, nothing turns, the panel shows it, no ledger is written. The same
// decision resumed while the cause persists keeps that route (no second
// record, no second notice); once the cause is gone it composes — still no
// second record, nothing re-sent — and the next timely source turns once.
// Since 6f68d71 the suspension fences the anchor chat alone: the project's
// other private chat keeps the ordinary path while the anchor chat is fenced
// (3a4777a..f236424 fenced both). The trusted withdrawal of that suspended
// route: since 86f615a (and on d2ecae2) no ledger was ever opened for it, so
// no drain can be confirmed — it refuses and the record stays (94d44a9..
// a0b5477 resolved and released the target in the same instance). The exit is
// by design: the Claude lineage's resumed decision composes on a fresh ledger
// and its composed withdrawal resolves; d2ecae2 may not create the ledger for
// a resumed decision and keeps refusing.
test(
  `REVIEW-FACT SW3 managed entry, failed composition after the decision (94d44a9; scope narrowed by 6f68d71, withdrawal since 86f615a): the record is durable and the route suspended — the anchor chat fenced, the owner told once, the panel shows it, no ledger, the project's other private chat ordinary with no notice; a resumed decision that fails again keeps that route; the trusted withdrawal refuses (drain unconfirmed) and the record, the fence and the panel stay; ${CERT ? "a resumed decision may not create the ledger: still suspended, still fenced, the withdrawal refuses again" : "once the cause is gone the same decision composes and the next source turns once; its composed withdrawal resolves and the owner's text is ordinary again"}`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_s1", "Remember WORD-suspended1. Reply OK.", { createdAt: future }),
        rawEvent("om_s1b", "Remember WORD-suspended1b. Reply OK.", { createdAt: future }),
        rawEvent("om_other", "Remember WORD-other-suspended. Reply OK.", { chat: "oc_other" }),
        rawEvent("om_plain", "ordinary after the release"),
        rawEvent("om_s2", "Remember WORD-suspended2. Reply OK.", { createdAt: future }),
        rawEvent("om_resumed", "Remember WORD-resumed. Reply OK.", { createdAt: future }),
      ],
    });
    const workspace = second.store.snapshot().projects.find((p) => p.id === "p").workspacePath;
    const suspended = {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: true,
    };
    await rm(workspace, { recursive: true });
    // The composition fails after the record is durable. (The handler's
    // diagnostic is logged outside the activation window: captured here.)
    const failed = await h.capture(() => h.decide());
    const { routing, ...entry } = failed;
    assert.deepEqual(routing, { status: "suspended", code: "managed_claude_unavailable" });
    assert.equal(runtimeHeld(second), false);
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, suspended);
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [entry]);
    assert.match(
      second.claudeDiagnostic(),
      /交接决定后未装配（managed_claude_unavailable），目标保持围栏直至同一决定恢复装配/,
    );
    assert.equal(h.ledger(), null, "nothing was opened: the composition failed before any ledger");
    // The target is fenced: the first owner source carries the notice and is
    // never executed; the next one changes nothing.
    await second.emit("fenced source: the notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    assert.deepEqual(
      h.sendRequests().map((r) => [r.data.receive_id, JSON.parse(r.data.content).text]),
      [["oc_dm", "Claude 私聊路由已暂停（managed_claude_unavailable）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。"]],
    );
    await second.emit("fenced source: no second notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.sendRequests().length, 1);
    assert.equal(h.legacy.length, 0);
    // The suspension claims the anchor chat only: the project's other private
    // chat keeps the ordinary path, with no notice and no turn.
    await second.emit("other chat while suspended");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.sendRequests().length, 1, "no notice for the other chat");
    assert.equal(h.legacy.length, 1, "the other chat took the ordinary path");
    assert.match(h.legacy[0].text, /WORD-other-suspended\./);
    // Resumed while the cause persists: the same suspended route, nothing new.
    assert.deepEqual(await h.decide(), failed);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, suspended);
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [entry]);
    assert.equal(h.sendRequests().length, 1);
    assert.equal(h.ledger(), null);
    // The trusted withdrawal cannot confirm the drain — no ledger was ever
    // opened for this route, so there is nothing to confirm — and refuses
    // before the record is touched: the record stays, the anchor chat stays
    // fenced, the pilot start stays unavailable, a second attempt refuses the
    // same way and no notice is sent again. (94d44a9..a0b5477: the withdrawal
    // resolved and released the target in the same instance.)
    await assert.rejects(h.capture(() => h.withdraw()), { code: "claude_handover_drain_unconfirmed" });
    assert.equal(runtimeHeld(second), false);
    await assert.rejects(h.capture(() => h.withdraw()), { code: "claude_handover_drain_unconfirmed" });
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1, "the record stays");
    if (CERT)
      // d2ecae2 retires the suspended route before its audit: the panel then
      // carries the audit's code instead of the composition's.
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        ...suspended,
        code: "claude_handover_drain_unconfirmed",
      });
    else assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, suspended);
    await second.emit("ordinary after the refused withdrawal");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 1, "the owner's text is still fenced");
    assert.equal(h.sendRequests().length, 1, "no notice on the refusal");
    assert.equal(h.ledger(), null);
    // The cause is gone: the same decision resumes.
    await mkdir(workspace);
    if (CERT) {
      // The resumed decision may not create the ledger: it composes nothing
      // again — still one record, no new notice — the anchor chat stays
      // fenced and the withdrawal keeps refusing. No exit short of a ledger
      // the design accepts (see the identity suite).
      const { routing: again } = await h.decide();
      assert.deepEqual(again, { status: "suspended", code: "claude_handover_drain_unconfirmed" });
      assert.equal(h.ledger(), null);
      assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
      await second.emit("resumed: still fenced");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 1, "the anchor chat stays fenced");
      await assert.rejects(h.capture(() => h.withdraw()), { code: "claude_handover_drain_unconfirmed" });
      assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
      await h.close(second);
      return;
    }
    assert.deepEqual(await h.decide(), { ...entry, routing: { status: "composed" } });
    assert.equal(runtimeHeld(second), false);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1, "no second record");
    assert.equal(h.sendRequests().length, 1, "no notice on the resume");
    assert.deepEqual(h.ledger(), { claims: [], turns: [], launches: [], fenced: [] });
    await second.emit("resumed: the next timely source turns once");
    await managedChecks(h, second, { model: 1, sends: 2 });
    assert.deepEqual(h.ledger().claims, ["om_s2"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    // The composed route's withdrawal drains that ledger and resolves: the
    // record is gone, the pilot start is available, the owner's text is
    // ordinary again.
    await h.withdraw();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(runtimeHeld(second), false);
    // Even a timely source of the anchor chat is ordinary again — no turn.
    await second.emit("timely anchor source after the release");
    await managedChecks(h, second, { model: 1, sends: 2 });
    assert.equal(h.legacy.length, 2);
    assert.match(h.legacy[1].text, /WORD-resumed\./);
    assert.equal(h.sendRequests().length, 2, "no notice on the release");
    await h.close(second);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    // No later decision is composed after this withdrawal: the next composition
    // for this chat claims sources and never dispatches them (S4R below).
  },
);

// S4R: what a later decision meets after a composed route's trusted
// withdrawal. Until 6427ce5 (6f68d71 and d2ecae2 alike — the withdrawal designs
// differ, this did not) the withdrawal retired the binding with reason
// "revoked", and the stop was written to the ledger's enrollment lifecycle,
// where a revoked state is final (the upsert never leaves it). A later
// composition — in the same instance or, as here, in a new one — looked the
// enrollment up for the same conversation and approval and its enroll refused
// with authorization_revoked. The claim was written first: every timely source
// of the anchor chat was claimed durably, then dropped as { status: "ignored" }
// — no turn, no reply, no notice, no diagnostic; the ordinary path denied the
// claimed source and a redelivery was a duplicate. The panel showed the route
// composed. (A close without a withdrawal kept the enrollment — the shutdown
// stop is retain-only — and the next instance's composition turned: the M4 and
// E3b restart cases. Removing the ledger was the only exit short of the
// design's own: see the identity suite.)
// 6427ce5: the retire stops the session and keeps the enrollment — no
// lifecycle row, no local disable — and the retired binding stays fenced by
// its own state; the later decision's composition binds the same conversation
// and every timely source turns once, a redelivery a duplicate. After that
// route's own withdrawal the next source is the ordinary path's and nothing
// new is claimed: the kept enrollment does not let a retired binding run.
test(
  `REVIEW-FACT S4R managed entry, a decision after a composed withdrawal (${RETAIN ? "6427ce5" : "6f68d71 and d2ecae2 alike"}): ${RETAIN ? "in a new instance the later decision composes and serves the anchor chat's timely sources — each once, a redelivery a duplicate — through the enrollment the withdrawal kept (one enrollment, never revoked, three dispatches); its own withdrawal resolves, after which the next source is the ordinary path's and nothing new is claimed" : "the later decision — in a new instance — composes and claims the anchor chat's timely sources durably but never dispatches them; no turn, no reply, no notice, no diagnostic, the ordinary path denies them and a redelivery is a duplicate; the panel shows composed; the withdrawal of that silent route resolves"}`,
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    // aa9b110 refuses a withdrawal over an uncertain delivery (WX1); this
    // fact is about a clean one across three replies, so the stand-in answers
    // each send with its own receipt, as Feishu does.
    const h = await managed(t, SETTLE ? { receipts: "unique" } : {});
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    // A composed route that served one turn, then withdrawn cleanly.
    const second = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_s2", "Remember WORD-served. Reply OK.", { createdAt: future })],
    });
    assert.equal((await h.decide()).routing.status, "composed");
    await second.emit("served before the withdrawal");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_s2"]);
    await h.withdraw();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
    await h.close(second);
    assert.deepEqual(h.ledger().launches, ["stopped"]);
    // A new instance, a new decision on the same chat.
    const third = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_s3", "Remember WORD-after. Reply OK.", { createdAt: future }),
        rawEvent("om_s3", "Remember WORD-after. Reply OK.", { createdAt: future, eventId: "evt_om_s3_again" }),
        rawEvent("om_s3b", "Remember WORD-after2. Reply OK.", { createdAt: future }),
        rawEvent("om_s3c", "Remember WORD-after3. Reply OK.", { createdAt: future }),
      ],
    });
    assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
    assert.equal((await h.decide()).routing.status, "composed");
    assert.equal(runtimeHeld(third), false);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    if (RETAIN) {
      // The enrollment the withdrawal kept is the one this composition
      // binds: each source is served once and a redelivery is a duplicate.
      const diagnostics = third.claudeDiagnostics().length;
      await third.emit("the next timely source");
      await managedChecks(h, third, { model: 2, sends: 2 });
      await third.emit("its redelivery");
      await managedChecks(h, third, { model: 2, sends: 2 });
      await third.emit("the source after it");
      await managedChecks(h, third, { model: 3, sends: 3 });
      assert.equal(h.legacy.length, 0, "served by the route, never the ordinary path");
      assert.equal(third.claudeDiagnostics().length, diagnostics, "no diagnostic");
      assert.deepEqual(h.ledger().claims, ["om_s2", "om_s3", "om_s3b"]);
      assert.deepEqual(h.ledger().turns, ["completed", "completed", "completed"]);
      // Three replies delivered: nothing unconfirmed (the panel says so only
      // when something is), so this route's withdrawal is not WX1's.
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      if (SETTLE) {
        assert.deepEqual(
          h.settlement().deliveries.map((d) => d.state),
          ["sent", "sent", "sent"],
          "three replies delivered, none unconfirmed",
        );
        assert.deepEqual(h.settlement().withdrawn, []);
      }
      // One enrollment, never revoked, three dispatches (ids do not sort by
      // arrival).
      const rows = () => {
        const r = enrollmentRows(join(h.f.domain.actualRoot, "managed-claude.sqlite"));
        r.dispatches.sort();
        return r;
      };
      assert.deepEqual(rows(), {
        enrollments: 1,
        lifecycle: [],
        dispatches: ["om_s2", "om_s3", "om_s3b"],
      });
      // Its own withdrawal resolves and the next source is no longer the
      // route's: the ordinary path records it (the pilot's terminal lane takes
      // it from there) and nothing new is claimed — the kept enrollment does
      // not let a retired binding run.
      const logged = third.claudeDiagnostics().length;
      await h.capture(() => h.withdraw());
      assert.equal(third.claudeDiagnostics().length, logged, "a clean withdrawal logs nothing");
      assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
      assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
      await third.emit("after the second withdrawal");
      await managedChecks(h, third, { model: 3, sends: 3 });
      const ordinary = third.store.snapshot();
      assert.ok(ordinary.events.some((e) => e.id === "p:message:om_s3c"), "the ordinary path's record");
      assert.ok(
        ordinary.messages.some(
          (m) => m.projectId === "p" && m.direction === "inbound" && /WORD-after3/.test(m.text),
        ),
      );
      assert.deepEqual(h.ledger().claims, ["om_s2", "om_s3", "om_s3b"]);
      assert.deepEqual(rows(), {
        enrollments: 1,
        lifecycle: [],
        dispatches: ["om_s2", "om_s3", "om_s3b"],
      });
      await h.close(third);
      assert.deepEqual(h.ledger().launches, ["stopped", "stopped"]);
      // No fourth cycle here (before aa9b110): the stand-in's fixed receipt
      // makes the second and third replies `receipt_conflict` (deliveries
      // `uncertain`), and two uncertain deliveries hold both capacity slots — a
      // fourth reply fails `capacity_exhausted` before the send, which rejects
      // the ingress callback instead of settling it (registered in the report).
      return;
    }
    const diagnostics = third.claudeDiagnostics().length;
    // The next timely source, its redelivery and the one after it: claimed,
    // never dispatched — nothing sent, nothing logged, nothing ordinary.
    await third.emit("the next timely source");
    await third.emit("its redelivery");
    await third.emit("the source after it");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 0, "the ordinary path denies the claimed sources");
    assert.equal(third.claudeDiagnostics().length, diagnostics, "no diagnostic for the dropped sources");
    assert.deepEqual(h.ledger().claims, ["om_s2", "om_s3", "om_s3b"]);
    assert.deepEqual(h.ledger().turns, ["completed"], "only the withdrawn route's turn");
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    // The cause in the ledger: the withdrawn route's revoked enrollment is the
    // only one, and the new composition produced no dispatch.
    assert.deepEqual(enrollmentRows(join(h.f.domain.actualRoot, "managed-claude.sqlite")), {
      enrollments: 1,
      lifecycle: [{ state: "revoked", reason: "revoked" }],
      dispatches: ["om_s2"],
    });
    // The withdrawal of the silent route resolves: nothing of it ever ran.
    await h.withdraw();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, true);
    assert.equal((await h.snapshot()).ownerPilotClaudeHandover, undefined);
    await h.close(third);
  },
);

// SW4: the per-project boundary. The decision takes it synchronously before
// anything is written and releases it once its route is attached; a second
// decision of the same project in that window is refused busy — never a failed
// write — so three at once compose exactly once. A private-chat source that
// arrives while the boundary is held neither takes the ordinary path nor
// turns; it resumes through the attached route, exactly once.
test(
  "REVIEW-FACT SW4 managed entry, the boundary (94d44a9): three decisions at once compose exactly once — one fulfils and the others are refused busy at the boundary, one record, nothing appended; the boundary is taken when a decision starts and released when its route is attached; a private-chat source arriving while it is held neither takes the ordinary path nor turns until it is released, then resumes through the attached route exactly once",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_held", "Remember WORD-held. Reply OK.", { createdAt: future }),
        rawEvent("om_held", "Remember WORD-held. Reply OK.", { createdAt: future, eventId: "evt_again" }),
        rawEvent("om_other", "Remember WORD-other-held. Reply OK.", { chat: "oc_other" }),
      ],
    });
    // Three decisions in one tick: the first takes the boundary before its
    // first await; the others find no record yet and the boundary taken.
    const decisions = Promise.allSettled([h.decide(), h.decide(), h.decide()]);
    assert.equal(runtimeHeld(second), true, "the boundary is taken when the decision starts");
    const settled = await decisions;
    assert.equal(settled.filter((r) => r.status === "fulfilled").length, 1);
    const decided = settled.find((r) => r.status === "fulfilled").value;
    for (const refused of settled.filter((r) => r.status === "rejected"))
      assert.equal(refused.reason.code, "claude_handover_busy");
    const { routing, ...entry } = decided;
    assert.deepEqual(routing, { status: "composed" });
    assert.equal(runtimeHeld(second), false, "released once the route is attached");
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [entry]);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    // Afterwards the same decision is idempotent.
    assert.deepEqual(await h.decide(), decided);
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
    // A source arriving while the boundary is held: no ordinary path, no turn
    // until it is released; then it resumes through the attached route, once.
    const rt = second.instance.runtime;
    rt.holdClaudeTarget("p");
    assert.throws(() => rt.holdClaudeTarget("p"), (error) => error.code === "claude_handover_busy");
    const held = second.emit("anchor source while held");
    await sleep(500);
    assert.equal(h.legacy.length, 0, "not the ordinary path");
    assert.equal(h.model.requests.length, 0, "no turn");
    assert.deepEqual(h.ledger(), { claims: [], turns: [], launches: [], fenced: [] });
    // Released with no other route: the current one keeps serving.
    rt.releaseClaudeTarget("p");
    assert.equal(runtimeHeld(second), false);
    await held;
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_held"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    assert.equal(h.legacy.length, 0);
    // Redelivery after the release: a duplicate, never a second turn.
    await second.emit("redelivery after the release");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_held"]);
    // The other private chat is ordinary.
    await second.emit("other chat");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /WORD-other-held\./);
    await h.close(second);
  },
);

// SW5 (3a4777a): the ledger path cannot be opened once the decision is in
// effect — a directory, or a file that is not the ledger. The decision
// persists the record first and then composes nothing; the suspension's own
// residue is absent (logged, never a failed composition) and the fence stands
// on the record alone: the decision resolves suspended, the boundary is
// released, the anchor chat's sources are fenced with one notice across a
// resumed decision, pilot commands stay refused, the panel shows the fenced
// state and the ledger path is untouched. (94d44a9: the decision rejected
// after its record, the retry answered "suspended" while fencing nothing.)
//
// The code differs by design: the Claude lineage resolves with the ledger's
// own error (ERR_SQLITE_ERROR); d2ecae2's certificate design reports its drain
// audit's refusal instead (claude_handover_drain_unconfirmed).
//
// The withdrawal: since 86f615a (and on d2ecae2) nothing readable at the path
// means no confirmed drain — the withdrawal refuses before the record is
// touched; the record, the fence and the suspended panel stay, the pilot
// start stays unavailable and a second attempt refuses the same way.
// (3a4777a..a0b5477: the withdrawal resolved and released the target.) The
// exit differs by design as well: once the path is freed, the Claude lineage's
// restart composes on a fresh ledger and its composed withdrawal resolves;
// d2ecae2 may not create the ledger for a resumed decision, stays suspended
// with a notice of its own and keeps refusing.
for (const [shape, plant, untouched] of [
  [
    "a directory",
    (file) => mkdir(file),
    (file) => assert.equal(statSync(file).isDirectory(), true),
  ],
  [
    "a file that is not the ledger",
    (file) => writeFile(file, "not a database\n"),
    (file) => assert.equal(readFileSync(file, "utf8"), "not a database\n"),
  ],
])
  test(
    `REVIEW-FACT SW5 managed entry, the ledger path holding ${shape} (3a4777a; withdrawal since 86f615a): the decision resolves suspended and fenced with its record durable and the boundary released; the anchor chat's sources are fenced with one owner notice across a resumed decision, pilot commands stay refused, the panel shows the fenced state, the ledger path is untouched; the withdrawal refuses (claude_handover_drain_unconfirmed) and leaves the record, the fence and the suspended panel in place — the anchor chat's next source is fenced without a second notice; ${CORE ? "the withdrawal refuses on Core's block (claude_handover_ledger_blocked) and leaves the record, the fence and the suspended panel in place; a restart with the path freed creates no ledger: the block never lifts (claude_handover_ledger_blocked), still suspended with one notice of its own, the withdrawal refuses again and the anchor chat stays fenced" : CERT ? "a restart with the path freed creates no ledger: still suspended with one notice of its own, the withdrawal refuses again and the anchor chat stays fenced" : "a restart with the path freed composes on a fresh ledger and its composed withdrawal resolves — the record gone, the pilot start available, the anchor chat ordinary again"}`,
    { timeout: 300000 },
    async (t) => {
      if (!requiresCli(t)) return;
      const h = await managed(t);
      // 9df8aed: what is at the path was never verified by Core — recorded as
      // blocked and refused as untrusted; every later composition, and the
      // withdrawal, name the block itself.
      const code = CORE ? "claude_handover_ledger_untrusted" : CERT ? "claude_handover_drain_unconfirmed" : "ERR_SQLITE_ERROR";
      const restartCode = CORE ? "claude_handover_ledger_blocked" : code;
      const withdrawCode = CORE ? "claude_handover_ledger_blocked" : "claude_handover_drain_unconfirmed";
      const first = await h.activate(null);
      const proof = h.proof(first);
      await h.close(first);
      const future = Date.now() + 3_600_000;
      const second = await h.activate(h.proposal(proof), {
        p: [
          rawEvent("om_edge", "Remember WORD-edge. Reply OK.", { createdAt: future }),
          rawEvent("om_cmd", pilotCommand),
          rawEvent("om_edge2", "Remember WORD-edge2. Reply OK.", { createdAt: future }),
          // After the refused withdrawal.
          rawEvent("om_edge3", "Remember WORD-edge3. Reply OK.", { createdAt: future }),
        ],
      });
      // The activation-time route (a carried proposal, no decision in effect)
      // names the target but fences nothing.
      assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code: "managed_claude_unavailable",
        fenced: false,
      });
      const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
      await plant(ledgerFile);
      // Resolved, not rejected: the record is durable and the target fenced by
      // the route this instance holds for it.
      const decided = await h.capture(() => h.decide());
      const { routing, ...entry } = decided;
      assert.deepEqual(routing, { status: "suspended", code });
      assert.equal(runtimeHeld(second), false);
      const handovers = second.store.snapshot().ownerPilotClaudeHandover.handovers;
      assert.equal(handovers.length, 1);
      assert.deepEqual(handovers[0], entry);
      // The decide logs the failed composition, then the route's absent
      // residue: two lines, in that order.
      if (CORE) t.diagnostic("SW5 diagnostics after the decision: " + JSON.stringify(second.claudeDiagnostics()));
      const lines = second.claudeDiagnostics().slice(-2);
      if (CORE) {
        // 9df8aed (both shapes, both trees): the decision's own line carries
        // the typed refusal's cause — Core saw what it never verified and
        // recorded the path as blocked — and no residue line follows it (the
        // decision's route is the record's suspension, which opens nothing);
        // the line before it is the activation-time route's.
        assert.equal(second.claudeDiagnostics().length, 2, "exactly two lines so far");
        assert.match(
          lines[0],
          /^\[Cingcing\] Claude 私聊路由未装配（managed_claude_unavailable），仅挂起提案中归属可验证的项目 p；其他项目不受影响。 Owner pilot Claude handover is not in effect$/,
        );
        assert.match(
          lines[1],
          /^\[Cingcing\] Claude 私聊路由在交接决定后未装配（claude_handover_ledger_untrusted），目标保持围栏直至同一决定恢复装配；其他项目不受影响。 A (ledger Core never verified|file Core never verified) is at the Claude ledger path; recorded as blocked, nothing composes on it$/,
          "the typed refusal's cause, once",
        );
      } else {
        assert.match(
          lines[0],
          new RegExp(`交接决定后未装配（${code}），目标保持围栏直至同一决定恢复装配`),
          "the diagnostic now describes a fence that is there",
        );
        if (!CERT)
          assert.match(
            lines[0],
            / (unable to open database file|file is not a database)$/,
            "the ledger's own error is the cause",
          );
        assert.match(
          lines[1],
          /Claude 私聊账本无法打开，挂起的路由只以交接记录围栏；账本不可读期间旧 claim 无法拒绝普通路径。 (unable to open database file|file is not a database)$/,
          "the residue is absent, logged",
        );
      }
      // The first anchor source: fenced, and the owner told once (that notice
      // is the one send).
      await second.emit("anchor source after the decision");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 0, "never the ordinary path");
      assert.equal(h.sendRequests().length, 1, "exactly one notice");
      assert.match(
        JSON.parse(h.sendRequests()[0].data.content).text,
        new RegExp(`^Claude 私聊路由已暂停（${code}）：`),
      );
      assert.equal(h.sendRequests()[0].data.receive_id, "oc_dm");
      // Pilot commands are never claimed (the notice above is the one send).
      await second.emit("pilot command");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 0);
      const panel = await h.snapshot();
      assert.deepEqual(panel.ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code,
        fenced: true,
      });
      assert.equal(panel.ownerPilotStartAvailable, false);
      // A resumed decision: the same receipt, one record, and the next source
      // fenced without a second notice.
      assert.deepEqual(await h.capture(() => h.decide()), decided);
      assert.equal(runtimeHeld(second), false);
      assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
      await second.emit("anchor source after the resumed decision");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 0);
      assert.equal(h.sendRequests().length, 1, "no second notice");
      // The ledger path is untouched.
      untouched(ledgerFile);
      // The withdrawal cannot confirm the drain — nothing at the path is
      // readable — and refuses before the record is touched: the record, the
      // fence and the suspended panel stay and the pilot start stays
      // unavailable. What the refusal adds to the diagnostics differs by
      // lineage: the Claude lineage before aa9b110 logs nothing for it (the
      // last line stays the resumed decision's failed composition); d2ecae2's
      // handler rebuilds the suspended route, so it adds the replacement
      // route's absent-residue line and no refusal of its own; aa9b110's
      // withdrawal handler logs every refusal with one line of its own.
      const refusedWithdrawal = second.claudeDiagnostics().length;
      if (CORE) t.diagnostic("SW5 diagnostics before the refused withdrawal: " + JSON.stringify(second.claudeDiagnostics()));
      assert.match(
        second.claudeDiagnostics()[refusedWithdrawal - 1],
        new RegExp(`交接决定后未装配（${CORE ? "claude_handover_ledger_blocked|claude_handover_ledger_untrusted" : code}），目标保持围栏直至同一决定恢复装配`),
        "the last line before the refusal is the resumed decision's failed composition",
      );
      await assert.rejects(h.capture(() => h.withdraw()), { code: withdrawCode });
      const logged = second.claudeDiagnostics().slice(refusedWithdrawal);
      assert.equal(
        logged.length,
        SETTLE || CERT ? 1 : 0,
        "the refusal itself is logged by neither handler before aa9b110 (d2ecae2 adds only its rebuild's residue line), once by the withdrawal handler since",
      );
      if (CORE) t.diagnostic("SW5 withdrawal refusal logged: " + JSON.stringify(logged));
      if (SETTLE)
        assert.deepEqual(logged, [
          `[Cingcing] Claude 私聊撤回被拒（${withdrawCode}）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理。`,
        ]);
      if (CERT)
        assert.match(
          logged[0],
          /Claude 私聊账本无法打开，挂起的路由只以交接记录围栏；账本不可读期间旧 claim 无法拒绝普通路径。 /,
          "d2ecae2: the only line the refused withdrawal adds is its rebuild's absent-residue line",
        );
      assert.equal(runtimeHeld(second), false);
      assert.equal(
        second.store.snapshot().ownerPilotClaudeHandover.handovers.length,
        1,
        "the record stays",
      );
      untouched(ledgerFile);
      const held = await h.snapshot();
      assert.deepEqual(held.ownerPilotClaudeRouting, {
        projectId: "p",
        status: "suspended",
        code,
        fenced: true,
      });
      assert.equal(held.ownerPilotStartAvailable, false);
      // The fence stands: the next anchor source is ignored, no second notice.
      await second.emit("anchor source after the refused withdrawal");
      await managedChecks(h, second, { model: 0, sends: 1 });
      assert.equal(h.legacy.length, 0, "still fenced");
      // A second attempt refuses the same way: the record is still in effect.
      await assert.rejects(h.capture(() => h.withdraw()), { code: withdrawCode });
      assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
      // The instance stops cleanly with the record in effect.
      await h.close(second);
      // The exit, by design.
      await rm(ledgerFile, { recursive: true, force: true });
      const third = await h.activate(h.proposal(proof), {
        p: [rawEvent("om_after", "ordinary after the exit")],
      });
      if (CERT || CORE) {
        // The resumed decision may not create the ledger: still suspended,
        // a notice of its own, the withdrawal refuses again and the anchor
        // chat stays fenced. (9df8aed: Core's block names the code now.)
        assert.equal(existsSync(ledgerFile), false, "nothing is created");
        if (CORE) t.diagnostic("SW5 restart diagnostics: " + JSON.stringify(third.claudeDiagnostics()));
        assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
          projectId: "p",
          status: "suspended",
          code: restartCode,
          fenced: true,
        });
        await third.emit("anchor source after the restart");
        await managedChecks(h, third, { model: 0, sends: 2 });
        assert.equal(h.legacy.length, 0, "the anchor chat stays fenced");
        assert.match(
          JSON.parse(h.sendRequests()[1].data.content).text,
          new RegExp(`^Claude 私聊路由已暂停（${restartCode}）：`),
        );
        await assert.rejects(h.capture(() => h.withdraw()), { code: restartCode });
        assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
        assert.equal(third.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
      } else {
        // The restart composes on a fresh ledger; its composed withdrawal
        // drains that ledger and resolves — the record gone, the pilot start
        // available, the next source ordinary, no notice.
        assert.equal(existsSync(ledgerFile), true, "the restart creates the ledger");
        assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
        await h.withdraw();
        const after = await h.snapshot();
        assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
        assert.equal(after.ownerPilotClaudeHandover, undefined);
        assert.equal(after.ownerPilotStartAvailable, true);
        await third.emit("ordinary after the exit");
        await managedChecks(h, third, { model: 0, sends: 1 });
        assert.equal(h.legacy.length, 1);
        assert.match(h.legacy[0].text, /ordinary after the exit/);
      }
      await h.close(third);
    },
  );

// aa9b110 (plan item ②): the trusted withdrawal stops the sessions keeping the
// enrollment, settles from the ledger what never completed or was provably
// never sent, and refuses — changing nothing — when a reply's send ended
// unknown or a turn cannot be proved stopped. The stand-in's fixed receipt
// makes the second reply of one ledger a receipt conflict: its delivery is
// `uncertain` with an attempt, the shape a send that ended unknown leaves.
test(
  "REVIEW-FACT WX1 (aa9b110) managed entry, a refused withdrawal: with a reply whose send ended unknown (the second reply's fixed receipt is a conflict → delivery uncertain with an attempt) the trusted withdrawal refuses with claude_handover_send_unconfirmed before anything changes — one diagnostic line, the record in effect, the route composed and serving on (a new source turns and is answered through a new session of the kept enrollment), nothing resent, no settlement row, the boundary released; the second withdrawal refuses the same way",
  { timeout: 420000, skip: SETTLE ? false : "aa9b110: withdrawal settlement" },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_wx1", "Remember WORD-wx1. Reply OK.", { createdAt: future }),
        rawEvent("om_wx1b", "Remember WORD-wx1b. Reply OK.", { createdAt: future }),
        rawEvent("om_wx1c", "Remember WORD-wx1c. Reply OK.", { createdAt: future }),
        rawEvent("om_wx1b", "Remember WORD-wx1b. Reply OK.", { createdAt: future, eventId: "evt_wx1b_again" }),
      ],
    });
    assert.equal((await h.decide()).routing.status, "composed");
    await second.emit("the first source");
    await managedChecks(h, second, { model: 1, sends: 1 });
    await second.emit("the second source");
    await managedChecks(h, second, { model: 2, sends: 2 });
    assert.deepEqual(h.ledger().claims, ["om_wx1", "om_wx1b"]);
    assert.deepEqual(h.ledger().turns, ["completed", "completed"]);
    assert.deepEqual(
      h.settlement().deliveries.map((d) => d.state),
      ["sent", "uncertain"],
    );
    assert.equal(typeof h.settlement().deliveries[1].attemptId, "string", "the send was attempted");
    assert.equal(runtimeHeld(second), false);
    const before = { sends: h.f.counts.sends, rest: h.sendRequests().length, model: h.model.requests.length };
    const refused = await h.capture(() => outcome(h.withdraw()));
    assert.equal(refused, "claude_handover_send_unconfirmed");
    // 9df8aed: the refusal line names the unknown delivery (source, attempt,
    // state) and what alone may reconcile it; the attempt id is random.
    const refusals = () => second.claudeDiagnostics().filter((d) => /私聊撤回/.test(d));
    assert.deepEqual(
      refusals().map((line) => line.replace(/尝试 [0-9a-f-]{36}/, "尝试 <attempt>")),
      [
        CORE
          ? "[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_wx1b（尝试 <attempt>，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本。"
          : "[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理。",
      ],
    );
    const snapshot = await h.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, false, "the record is in effect");
    assert.equal(snapshot.ownerPilotClaudeHandover.projectId, "p");
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, {
      projectId: "p",
      status: "composed",
      unconfirmed: 1,
    });
    assert.equal(runtimeHeld(second), false, "the boundary is released");
    await sleep(500);
    assert.equal(h.f.counts.sends, before.sends, "nothing resent");
    assert.equal(h.sendRequests().length, before.rest);
    assert.equal(h.model.requests.length, before.model);
    assert.deepEqual(h.settlement().withdrawn, [], "a refusal settles nothing");
    assert.deepEqual(h.ledger().claims, ["om_wx1", "om_wx1b"]);
    // The binding serves on: the refused withdrawal's stop ended the first
    // session, and the next source opens a new one through the kept enrollment.
    await second.emit("the third source");
    await managedChecks(h, second, { model: 3, sends: 3 });
    assert.equal(h.legacy.length, 0, "served by the route");
    assert.deepEqual(h.ledger().claims, ["om_wx1", "om_wx1b", "om_wx1c"]);
    assert.deepEqual(h.ledger().turns, ["completed", "completed", "completed"]);
    t.diagnostic("launches after the refused withdrawal and a new turn: " + JSON.stringify(h.ledger().launches));
    // One launch stopped by the refusal's own stop, one active for the new
    // turn (launch ids are random, so the order is not a fact). 9df8aed: the
    // refusal stops nothing (the audit refuses before any stop), so the
    // session of the first turns serves the third as well.
    if (AUDIT) t.diagnostic("WX1 under the audit-first withdrawal: launches " + JSON.stringify(h.ledger().launches));
    assert.deepEqual(
      [...h.ledger().launches].sort(),
      AUDIT ? ["active"] : ["active", "stopped"],
    );
    // A redelivery of the uncertain reply's source: no second turn, no resend.
    await second.emit("the redelivery");
    await managedChecks(h, second, { model: 3, sends: 3 });
    assert.deepEqual(
      h.settlement().deliveries.map((d) => d.state),
      ["sent", "uncertain", "uncertain"],
    );
    // The second withdrawal refuses the same way; the route and the record
    // are as they were, and the enrollment was never revoked.
    assert.equal(await h.capture(() => outcome(h.withdraw())), "claude_handover_send_unconfirmed");
    assert.equal(second.claudeDiagnostics().filter((d) => /私聊撤回被拒/.test(d)).length, 2);
    assert.equal(runtimeHeld(second), false);
    const again = await h.snapshot();
    assert.equal(again.ownerPilotStartAvailable, false);
    assert.equal(again.ownerPilotClaudeHandover.projectId, "p");
    t.diagnostic("the panel after the second refusal: " + JSON.stringify(again.ownerPilotClaudeRouting));
    assert.equal(again.ownerPilotClaudeRouting.status, "composed");
    assert.equal(again.ownerPilotClaudeRouting.unconfirmed, 2);
    assert.equal("abandoned" in again.ownerPilotClaudeRouting, false);
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 1);
    assert.deepEqual(h.settlement().withdrawn, []);
    // One enrollment, never revoked; the refused withdrawals' stops ended
    // sessions, not the enrollment (dispatch ids do not sort by arrival).
    const rows = () => {
      const r = enrollmentRows(join(h.f.domain.actualRoot, "managed-claude.sqlite"));
      r.dispatches.sort();
      return r;
    };
    assert.deepEqual(rows(), { enrollments: 1, lifecycle: [], dispatches: ["om_wx1", "om_wx1b", "om_wx1c"] });
    await h.close(second);
  },
);

test(
  "REVIEW-FACT WX2 (aa9b110) managed entry, a turn in flight at the withdrawal that completes within the bound: the withdrawal takes the boundary and waits for the turn instead of settling — the owner's reply is delivered — then resolves with nothing settled as never answered (no settlement row, no count, no diagnostic): the record is gone, the pilot start is available, the next source is the ordinary path's",
  { timeout: 420000, skip: SETTLE ? false : "aa9b110: withdrawal settlement" },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await managed(t, {
      reply: async (body) => {
        await gate;
        return reply(body);
      },
    });
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_wx2", "Remember WORD-wx2. Reply OK.", { createdAt: future }),
        rawEvent("om_wx2b", "ordinary after the withdrawal", { createdAt: future }),
      ],
    });
    assert.equal((await h.decide()).routing.status, "composed");
    try {
      const turn = second.emit("the held source");
      await eventually(() => h.model.requests.length === 1, "the model call");
      let settled = false;
      // The capture window: the handler's own diagnostic, if any, is logged
      // inside the withdrawal call.
      const withdrawing = h.capture(() => h.withdraw()).then(
        (value) => ((settled = true), value),
        (error) => ((settled = true), error),
      );
      await sleep(1500);
      assert.equal(settled, false, "the withdrawal waits for the in-flight turn");
      assert.equal(runtimeHeld(second), true, "the boundary is held meanwhile");
      assert.equal((await h.snapshot()).ownerPilotClaudeHandover.projectId, "p", "the record is in effect meanwhile");
      assert.equal(h.f.counts.sends, 0, "no reply yet");
      const startedAt = Date.now();
      release();
      const withdrawn = await withdrawing;
      t.diagnostic(
        "the withdrawal answered " +
          JSON.stringify(withdrawn instanceof Error ? { error: withdrawn.code ?? withdrawn.message } : withdrawn) +
          " " +
          (Date.now() - startedAt) +
          " ms after the model was released",
      );
      assert.ok(!(withdrawn instanceof Error), String(withdrawn));
      assert.ok(Number.isSafeInteger(withdrawn.withdrawnAt), "the record's answer");
      await turn;
      const after = await h.snapshot();
      assert.equal(after.ownerPilotStartAvailable, true);
      assert.equal(after.ownerPilotClaudeHandover, undefined);
      assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      assert.equal(runtimeHeld(second), false);
      await managedChecks(h, second, { model: 1, sends: 1 });
      assert.equal(h.sendRequests().length, 1, "the reply only: no notice");
      assert.equal(JSON.parse(h.sendRequests()[0].data.content).text, "stored WORD-wx2");
      assert.deepEqual(h.ledger().claims, ["om_wx2"]);
      assert.deepEqual(h.ledger().turns, ["completed"]);
      assert.deepEqual(h.ledger().launches, ["stopped"]);
      assert.deepEqual(
        h.settlement().deliveries.map((d) => d.state),
        ["sent"],
      );
      assert.deepEqual(h.settlement().withdrawn, []);
      assert.equal(second.claudeDiagnostics().filter((d) => /私聊撤回/.test(d)).length, 0);
      // The next source is the ordinary path's (the pilot's terminal lane takes
      // it from there), and nothing new is claimed.
      await second.emit("after the withdrawal");
      await managedChecks(h, second, { model: 1, sends: 1 });
      const ordinary = second.store.snapshot();
      assert.ok(ordinary.events.some((e) => e.id === "p:message:om_wx2b"), "the ordinary path's record");
      assert.ok(
        ordinary.messages.some(
          (m) => m.projectId === "p" && m.direction === "inbound" && /ordinary after the withdrawal/.test(m.text),
        ),
      );
      assert.deepEqual(h.ledger().claims, ["om_wx2"]);
      await h.close(second);
    } finally {
      release();
    }
  },
);

test(
  "REVIEW-FACT WX3 (aa9b110) managed entry, a turn in flight that never finishes: the withdrawal waits for its bound (30 s), then stops the session, settles the turn as never answered in the ledger (settlement row interrupted; the turn row itself is left uncertain) and resolves — the record is gone, the pilot start is available — with one diagnostic line naming the count and the panel showing it; the stopped source's ingress is answered received, no reply and no notice reach the owner, the source stays claimed and its redelivery never turns, the next source is the ordinary path's, the enrollment kept",
  { timeout: 420000, skip: SETTLE ? false : "aa9b110: withdrawal settlement" },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await managed(t, {
      reply: async (body) => {
        await gate;
        return reply(body);
      },
    });
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_wx3", "Remember WORD-wx3. Reply OK.", { createdAt: future }),
        rawEvent("om_wx3", "Remember WORD-wx3. Reply OK.", { createdAt: future, eventId: "evt_wx3_again" }),
        rawEvent("om_wx3b", "ordinary after the withdrawal", { createdAt: future }),
      ],
    });
    assert.equal((await h.decide()).routing.status, "composed");
    try {
      const turn = second.emit("the held source").then(
        () => "acked",
        (error) => "not acknowledged: " + error.message,
      );
      await eventually(() => h.model.requests.length === 1, "the model call");
      const startedAt = Date.now();
      let withdrawn;
      // Captured: the handler's diagnostic is logged inside the call.
      try {
        withdrawn = await h.capture(() => h.withdraw());
      } finally {
        release();
      }
      const elapsed = Date.now() - startedAt;
      t.diagnostic("the withdrawal of a turn that never finished resolved in " + elapsed + " ms");
      assert.ok(elapsed >= 29_000, "the withdrawal waited for its bound: " + elapsed);
      assert.ok(elapsed < 90_000, "and not for the turn's own timeout: " + elapsed);
      t.diagnostic("the stopped source's ingress: " + (await turn));
      assert.equal(await turn, "acked");
      const after = await h.snapshot();
      assert.equal(after.ownerPilotStartAvailable, true);
      assert.equal(after.ownerPilotClaudeHandover, undefined);
      t.diagnostic("the panel after the withdrawal: " + JSON.stringify(after.ownerPilotClaudeRouting));
      assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed", abandoned: 1 });
      assert.equal(runtimeHeld(second), false);
      assert.deepEqual(
        second.claudeDiagnostics().filter((d) => /私聊撤回/.test(d)),
        [
          "[Cingcing] Claude 私聊撤回：项目 p 有 1 个轮次结清为未回答（已中断或未尝试发送），来源见账本 claude_withdrawn_turns；其余回复均已送达。",
        ],
      );
      await managedChecks(h, second, { model: 1, sends: 0 });
      assert.equal(h.sendRequests().length, 0, "no reply, no notice");
      assert.equal(h.legacy.length, 0);
      // The ledger: the stopped turn, its settlement row under its source, the
      // stopped launch, the kept enrollment.
      const settlement = h.settlement();
      t.diagnostic(
        "turns " + JSON.stringify(h.ledger().turns) + " deliveries " + JSON.stringify(settlement.deliveries) +
          " withdrawn " + JSON.stringify(settlement.withdrawn),
      );
      assert.deepEqual(h.ledger().claims, ["om_wx3"]);
      // The stop leaves the turn row `uncertain` (physical_stop_unreconciled);
      // the settlement row's kind is `interrupted` (H5b).
      assert.deepEqual(h.ledger().turns, ["uncertain"]);
      assert.deepEqual(h.ledger().launches, ["stopped"]);
      assert.deepEqual(settlement.deliveries, []);
      assert.equal(settlement.withdrawn.length, 1);
      assert.equal(settlement.withdrawn[0].kind, "interrupted");
      assert.equal(settlement.withdrawn[0].sourceKey, "om_wx3");
      // The redelivery of the settled source never turns and is never resent.
      await second.emit("the redelivery");
      await managedChecks(h, second, { model: 1, sends: 0 });
      assert.deepEqual(h.ledger().claims, ["om_wx3"]);
      assert.equal(h.settlement().withdrawn.length, 1);
      assert.equal(h.sendRequests().length, 0);
      // The next source is the ordinary path's.
      await second.emit("after the withdrawal");
      await managedChecks(h, second, { model: 1, sends: 0 });
      const ordinary = second.store.snapshot();
      assert.ok(ordinary.events.some((e) => e.id === "p:message:om_wx3b"), "the ordinary path's record");
      assert.deepEqual(h.ledger().claims, ["om_wx3"]);
      // The enrollment is kept: never revoked, the launch stopped (dispatch ids
      // do not sort by arrival).
      const rows = () => {
        const r = enrollmentRows(join(h.f.domain.actualRoot, "managed-claude.sqlite"));
        r.dispatches.sort();
        return r;
      };
      assert.deepEqual(rows(), { enrollments: 1, lifecycle: [], dispatches: ["om_wx3"] });
      await h.close(second);
    } finally {
      release();
    }
  },
);

// The order of aa9b110's withdrawal — stop first, settle (and possibly refuse)
// after — has a consequence for a refused withdrawal: it cuts a turn that did
// not finish within the bound, and a refusal settles nothing. Pinned as the
// fact it is (an observation for the report, not a desired behaviour).
test(
  `REVIEW-FACT WX4 (aa9b110${AUDIT ? "; 9df8aed: the audit refuses before any wait or stop" : ""}) managed entry, a refused withdrawal with a turn that never finishes: with an earlier unknown send (WX1's shape) and a turn in flight, ${AUDIT ? "the withdrawal refuses at once on the unknown send — the turn is neither waited for nor cut: one refusal line naming the delivery, the record in effect, the binding serving on, nothing resent, the session still active; once the model answers the turn completes and is delivered — a later refused withdrawal still settles nothing" : "the withdrawal waits its bound, stops the session — cutting the turn — and then refuses on the unknown send: one refusal line, the record in effect, the binding serving on, nothing resent; the cut turn is left uncertain with no settlement row and is not counted — a later refused withdrawal leaves it so"}`,
  { timeout: 420000, skip: SETTLE ? false : "aa9b110: withdrawal settlement" },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    // Only the third model call waits (the first two sources answer normally).
    let calls = 0;
    const h = await managed(t, {
      reply: async (body) => {
        if (++calls >= 3) await gate;
        return reply(body);
      },
    });
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const future = Date.now() + 3_600_000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_wx4", "Remember WORD-wx4. Reply OK.", { createdAt: future }),
        rawEvent("om_wx4b", "Remember WORD-wx4b. Reply OK.", { createdAt: future }),
        rawEvent("om_wx4c", "Remember WORD-wx4c. Reply OK.", { createdAt: future }),
        rawEvent("om_wx4c", "Remember WORD-wx4c. Reply OK.", { createdAt: future, eventId: "evt_wx4c_again" }),
        rawEvent("om_wx4d", "Remember WORD-wx4d. Reply OK.", { createdAt: future }),
      ],
    });
    assert.equal((await h.decide()).routing.status, "composed");
    try {
      await second.emit("the first source");
      await managedChecks(h, second, { model: 1, sends: 1 });
      await second.emit("the second source");
      await managedChecks(h, second, { model: 2, sends: 2 });
      assert.deepEqual(
        h.settlement().deliveries.map((d) => d.state),
        ["sent", "uncertain"],
      );
      // The third turn never finishes on its own.
      const turn = second.emit("the held source").then(
        () => "acked",
        (error) => "not acknowledged: " + error.message,
      );
      await eventually(() => h.model.requests.length === 3, "the model call");
      const before = { sends: h.f.counts.sends, rest: h.sendRequests().length };
      const startedAt = Date.now();
      const refused = await h.capture(() => outcome(h.withdraw()));
      const elapsed = Date.now() - startedAt;
      t.diagnostic("the refused withdrawal of a route with a turn that never finished answered " + refused + " in " + elapsed + " ms");
      assert.equal(refused, "claude_handover_send_unconfirmed");
      if (AUDIT) assert.ok(elapsed < 5_000, "refused at once, before any wait or stop: " + elapsed);
      else assert.ok(elapsed >= 29_000, "it waited its bound before stopping the turn: " + elapsed);
      if (AUDIT) {
        // Nothing was stopped: the turn is still in flight.
        assert.equal(
          await Promise.race([turn, sleep(300).then(() => "still in flight")]),
          "still in flight",
        );
      } else {
        t.diagnostic("the cut source's ingress: " + (await turn));
        assert.equal(await turn, "acked");
      }
      assert.deepEqual(
        second.claudeDiagnostics().filter((d) => /私聊撤回/.test(d)).map((line) => line.replace(/尝试 [0-9a-f-]{36}/, "尝试 <attempt>")),
        [
          AUDIT
            ? "[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_wx4b（尝试 <attempt>，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本；本次未结清轮次 1：om_wx4c（轮次状态 submitting），保持保护直到对账。"
            : "[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理。",
        ],
        "the refusal is logged; nothing is reported as settled",
      );
      const panel = await h.snapshot();
      t.diagnostic("the panel after the refused withdrawal: " + JSON.stringify(panel.ownerPilotClaudeRouting));
      assert.deepEqual(panel.ownerPilotClaudeRouting, { projectId: "p", status: "composed", unconfirmed: 1 });
      assert.equal(panel.ownerPilotStartAvailable, false);
      assert.equal(runtimeHeld(second), false);
      assert.equal(h.f.counts.sends, before.sends, "no reply, no notice for the cut turn");
      assert.equal(h.sendRequests().length, before.rest);
      // The ledger: the cut turn is uncertain and unsettled; its launch stopped.
      t.diagnostic(
        "turns " + JSON.stringify(h.ledger().turns) + " launches " + JSON.stringify(h.ledger().launches) +
          " withdrawn " + JSON.stringify(h.settlement().withdrawn) + " panel " + JSON.stringify((await h.snapshot()).ownerPilotClaudeRouting),
      );
      if (AUDIT) {
        // The in-flight turn is neither cut nor settled; its session serves on
        // (the turn row is still submitting: its reply was never asked for).
        assert.deepEqual(h.ledger().turns, ["completed", "completed", AUDIT_STATUS]);
        assert.deepEqual(h.settlement().withdrawn, []);
        assert.ok(h.ledger().launches.every((state) => state === "active"), "no session stopped: " + JSON.stringify(h.ledger().launches));
      } else {
        assert.deepEqual(h.ledger().turns, ["completed", "completed", "uncertain"]);
        assert.deepEqual(h.settlement().withdrawn, []);
        assert.ok(h.ledger().launches.every((state) => state === "stopped"), "every session stopped");
      }
      // Its redelivery is a duplicate: never a second turn. (Since 9df8aed the
      // held turn is not cut, so the chain is still busy: a redelivery emitted
      // now would only be answered once the model answers — it is emitted
      // there instead.)
      if (!AUDIT) {
        await second.emit("the redelivery");
        await managedChecks(h, second, { model: 3, sends: 2 });
      }
      // The binding serves on: once the model answers, the next source turns
      // (9df8aed: the held turn's own reply is delivered first).
      release();
      if (AUDIT) {
        assert.equal(await turn, "acked");
        await managedChecks(h, second, { model: 3, sends: 3 });
        await second.emit("the redelivery");
        await managedChecks(h, second, { model: 3, sends: 3 });
      } else {
        await second.emit("after the refusal");
        await managedChecks(h, second, { model: 4, sends: 3 });
      }
      // Since 9df8aed the binding's serving on is the held turn's own
      // completion: the model answered after the refusal and the reply was
      // delivered. (A fourth source is not emitted under the audit: the
      // stand-in's one fixed receipt makes every reply after the first a
      // conflict, and the fourth send never settles its ingress — a probe
      // showed the fourth turn itself completes, claimed, with a model
      // request; the real Feishu answers each message with its own id.)
      assert.deepEqual(
        h.ledger().claims,
        AUDIT ? ["om_wx4", "om_wx4b", "om_wx4c"] : ["om_wx4", "om_wx4b", "om_wx4c", "om_wx4d"],
      );
      // A second refused withdrawal still settles nothing.
      assert.equal(await h.capture(() => outcome(h.withdraw())), "claude_handover_send_unconfirmed");
      assert.deepEqual(h.settlement().withdrawn, []);
      assert.deepEqual(
        h.ledger().turns,
        AUDIT ? ["completed", "completed", "completed"] : ["completed", "completed", "uncertain", "completed"],
      );
      const rows = () => {
        const r = enrollmentRows(join(h.f.domain.actualRoot, "managed-claude.sqlite"));
        r.dispatches.sort();
        return r;
      };
      assert.deepEqual(rows(), {
        enrollments: 1,
        lifecycle: [],
        dispatches: AUDIT ? ["om_wx4", "om_wx4b", "om_wx4c"] : ["om_wx4", "om_wx4b", "om_wx4c", "om_wx4d"],
      });
      await h.close(second);
    } finally {
      release();
    }
  },
);
