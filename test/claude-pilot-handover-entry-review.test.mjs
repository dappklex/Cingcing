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
import { existsSync, readFileSync } from "node:fs";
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
import { ownerPilotApprovalId, ownerSuccessorApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  ownerPilotHandoverProof,
} from "../src/managed-owner-pilot-handover.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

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
    observed = new Map();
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
    panels: { handle: dispose, post() {} },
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
    receive,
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
  "REVIEW-FACT E1 ordinary entry: with the persistent handover in effect and a sealed selection file, only a timely unsealed source of the anchor chat turns; another private chat, old or timeless sources, sealed pilot sources and pilot commands never reach the model or the reply transport",
  { timeout: 300000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    await h.start({
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff: h.proof }],
      profile: h.profile,
    });
    const noClaude = async (label) => {
      await sleep(300);
      assert.deepEqual(h.model.requests, [], label + ": model requests");
      assert.deepEqual(h.outbound, [], label + ": replies");
    };
    // Another private chat of the same owner and application: not this route's
    // (claims() answers false). What the ordinary path then does with it
    // depends on the event's time: since 912b94f every canonical event whose
    // message carries Feishu's 13-digit create_time also carries `createdAt`,
    // but the ordinary path's field whitelist (runtime.mjs inboundFields) was
    // not extended — so a real-shaped event is ignored there, and only a
    // timeless one (as in every entry-level fixture) still reaches the
    // terminal. Pinned here as the fact; E4 shows it is not specific to the
    // handover.
    assert.deepEqual(
      await h.receive("om_other_timed", "Remember WORD-other-timed. Reply OK.", {
        chat: "oc_other",
        createdAt: Date.now(),
      }),
      { status: "ignored" },
    );
    await noClaude("other chat, real create_time");
    assert.equal(h.privateInputs.length, 0);
    assert.deepEqual(
      await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" }),
      { status: "received" },
    );
    await noClaude("other chat");
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.privateInputs[0].terminal, "dm-terminal");
    assert.match(h.privateInputs[0].text, /WORD-other\./);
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
    assert.equal(h.privateInputs.length, 1);
    // The pilot's own sealed source, redelivered with its command text: still
    // a pilot command, so the ordinary path refuses it and no fence row is
    // written (the route never saw it).
    assert.deepEqual(
      await h.receive("om_pilot_decision", "/cingcing-pilot start trial", { createdAt: Date.now() }),
      { status: "ignored" },
    );
    await noClaude("sealed pilot source, command text");
    assert.equal(h.privateInputs.length, 1);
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
    assert.equal(h.privateInputs.length, 1);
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
      assert.equal(h.privateInputs.length, 1, id);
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
    assert.equal(h.privateInputs.length, 1);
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
    assert.equal(h.privateInputs.length, 1);
  },
);

test(
  "REVIEW-FACT E2 ordinary entry: a selection without a proof, with a proof but no trusted decision, or naming another chat or owner is refused before any ledger opens and leaves the pilot state untouched; the next valid selection activates",
  { timeout: 240000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    const before = await h.pilotState();
    const entry = { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" };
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
// E3: with the handover decided but no route composed at all (the owner never
// sealed a selection file, or the managed composition carries no proposal),
// the anchor chat has no Claude route and nothing fences it: the ordinary path
// serves both private chats — the anchor chat's ordinary text included — and
// refuses only its pilot commands. The persistent record alone is not an
// exclusion for the ordinary path (runtime.mjs managedLegacyBlocked never reads
// it); a refused proposal is fenced (M3), no proposal is not.
test(
  "REVIEW-FACT E3 ordinary entry: with the handover decided but no Claude selection sealed, the ordinary path serves both private chats — the anchor chat's ordinary text included — refuses its pilot commands there, and nothing reaches a model or the reply transport",
  { timeout: 120000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    assert.equal(existsSync(join(h.dir, "claude-routing.json")), false);
    const instance = await activatePlugin(h.host, h.options);
    await instance.recovery;
    t.after(() => instance.close().catch(() => {}));
    assert.equal((await h.receive("om_dm", "Remember WORD-dm. Reply OK.")).status, "received");
    assert.equal((await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" })).status, "received");
    await sleep(300);
    // The terminal input embeds the project's history (the first message) in
    // the second one; the new-message block is the one that carries the
    // message's own chatId and source.
    assert.deepEqual(
      h.privateInputs.map(
        (input) => [input.terminal, .../"text":"Remember WORD-(\w+)\. Reply OK\.","chatId":"(\w+)","source":"feishu"\}/.exec(input.text)?.slice(1)],
      ),
      [
        ["dm-terminal", "dm", "oc_dm"],
        ["dm-terminal", "other", "oc_other"],
      ],
    );
    assert.equal((await h.receive("om_cmd", pilotCommand)).status, "ignored");
    await sleep(300);
    assert.equal(h.privateInputs.length, 2);
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.model.requests, []);
    assert.equal(existsSync(join(h.dir, "managed-claude.sqlite")), false);
    assert.deepEqual((await h.pilotState()).handover.handovers.length, 1);
  },
);
test(
  "REVIEW E3 desired: with the handover in effect and no Claude route composed, the anchor chat's new sources are not served silently by the ordinary path (the target stays protected or the owner is told), as a refused proposal already does",
  {
    timeout: 120000,
    todo: "19eef41: the ordinary path's deny gate (runtime.mjs managedLegacyBlocked) never reads the persistent handover record; only a live or composition-suspended Claude route claims the anchor chat, so with no proposal the record alone does not protect it",
  },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await ordinary(t);
    const instance = await activatePlugin(h.host, h.options);
    t.after(() => instance.close().catch(() => {}));
    await instance.recovery;
    assert.equal((await h.receive("om_dm", "Remember WORD-dm. Reply OK.")).status, "ignored");
    assert.equal(
      (await h.receive("om_other", "Remember WORD-other. Reply OK.", { chat: "oc_other" })).status,
      "received",
    );
  },
);

// ---------------------------------------------------------------------------
// Managed entry: createAtomicPlugin with the atomic Claude key and the pilot
// configured (the composition that registers the trusted entries).
// ---------------------------------------------------------------------------
async function managed(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-handover-managed-")));
  const legacy = [],
    gates = [],
    steps = [],
    diagnostics = [];
  const site = { stale: false };
  const sends = { refused: 0 };
  const restSends = [];
  const model = await localModel(reply);
  const f = await fixture(t, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    onRestClient(client) {
      // The isolated REST recorder. A refused send stands for Feishu not
      // accepting the suspension notice.
      const create = client.im.message.create;
      client.im.message.create = (request) => {
        if (sends.refused > 0) {
          sends.refused--;
          return Promise.reject(new Error("Feishu stand-in refused the send"));
        }
        restSends.push(request);
        return create(request);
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
// Assertions shared by the managed-entry ingress tests.
async function managedChecks(h, active, { model, sends }) {
  await sleep(300);
  assert.equal(h.model.requests.length, model, "model requests");
  assert.equal(h.f.counts.sends, sends, "reply sends");
  assert.equal(active.store.snapshot().worker.status, "ready", "the worker");
}

test(
  "REVIEW-FACT M1 managed entry: with no handover in effect every old pilot entry is callable and fails only for its own reason; the trusted decision is written through Core and read back; while in effect the panel offers no pilot start and every start entry refuses with one code, before and after a restart; every refusal leaves the writer intact and the trusted withdrawal lifts it",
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
    // Untrusted, malformed or misplaced decisions change nothing, and none of
    // them is a failed write: the next decision commits.
    h.site.stale = true;
    await assert.rejects(h.decide(), /pilot site changed/);
    h.site.stale = false;
    await assert.rejects(
      h.handler("decide-owner-pilot-claude-handover", {}),
      (error) => error.code === "atomic_managed_unavailable",
    );
    await assert.rejects(
      h.handler("decide-owner-pilot-claude-handover", { projectId: "q" }),
      (error) => error.code === "owner_pilot_handover_project_mismatch",
    );
    await assert.rejects(
      h.handler("withdraw-owner-pilot-claude-handover", { projectId: "p" }),
      (error) => error.code === "owner_pilot_handover_not_in_effect",
    );
    assert.equal(first.store.snapshot().ownerPilotClaudeHandover, undefined);
    // The decision.
    const entry = await h.decide();
    assert.equal(entry.decidedAt, entry.notBefore);
    assert.deepEqual(entry, {
      decidedAt: entry.decidedAt,
      notBefore: entry.notBefore,
      anchorDigest: h.proof(first).anchorDigest,
      activationsDigest: h.proof(first).activationsDigest,
    });
    assert.deepEqual(first.store.snapshot().ownerPilotClaudeHandover, {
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
    // A second decision while in effect is refused by the entry (outside the
    // write).
    await assert.rejects(h.decide(), (error) => error.code === "owner_pilot_handover_in_effect");
    // Every pilot start entry refuses, with a readable code.
    for (const name of oldEntries)
      await assert.rejects(h.handler(name, { projectId: "p" }), (error) => {
        assert.equal(error.code, "owner_pilot_handed_over", name);
        assert.equal(error.projectId, "p", name);
        return true;
      }, name);
    assert.equal(first.store.snapshot().managedRuntimeRoutes.activations.length, 1);
    // Restart: the record is persistent state; the exclusion holds at once.
    await h.close(first);
    const restarted = await h.activate(null);
    const afterRestart = await h.snapshot();
    assert.equal(afterRestart.ownerPilotStartAvailable, false);
    assert.deepEqual(afterRestart.ownerPilotClaudeHandover, during.ownerPilotClaudeHandover);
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
    const second = await h.decide();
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
    const entry = await h.decide();
    const proof = h.proof(first);
    await h.close(first);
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
    const entry = await h.decide();
    const proof = h.proof(first);
    await h.close(first);
    const timely = entry.notBefore + 1000;
    const second = await h.activate(h.proposal(proof), {
      p: [rawEvent("om_new1", "Remember WORD-restart1. Reply OK.", { createdAt: timely })],
    });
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
// is fixed at composition: it does not follow the record.
test(
  "REVIEW-FACT M3 managed entry: an atomic proposal naming another chat is refused at composition without a ledger; because the handover is in effect the named anchor project is suspended visibly — the owner is told once, in the anchor chat only, new private sources are fenced (no terminal input, no turn), a stranger's private source is fenced silently, pilot commands are never claimed, an undelivered notice is retried by the next fenced source; the suspension outlives the trusted withdrawal until a reload",
  { timeout: 300000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    await h.decide();
    const proof = h.proof(first);
    await h.close(first);
    h.sends.refused = 1;
    const second = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
      p: [
        rawEvent("om_a", "Remember WORD-suspended. Reply OK."),
        rawEvent("om_b", "Remember WORD-suspended-2. Reply OK."),
        rawEvent("om_stranger", "hello", { chat: "oc_stranger", actor: "ou_stranger" }),
        rawEvent("om_cmd", pilotCommand),
        rawEvent("om_timed", "Remember WORD-suspended-timed. Reply OK.", { createdAt: Date.now() + 1000 }),
        // After the trusted withdrawal.
        rawEvent("om_after", "ordinary after the withdrawal"),
      ],
    });
    assert.match(second.claudeDiagnostic(), /differs from the owner pilot anchor/);
    assert.equal(h.ledger(), null);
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
    // No second notice; a stranger's private source is fenced without one.
    await second.emit("third owner source: no second notice");
    await managedChecks(h, second, { model: 0, sends: 1 });
    await second.emit("stranger's private source");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.sendRequests().length, 1);
    assert.equal(h.sendRequests()[0].data.receive_id, "oc_dm");
    assert.equal(h.legacy.length, 0);
    // The route object answers "suspended"; the host's snapshot carries only
    // the handover, so the suspension itself is not readable there.
    const panel = await h.snapshot();
    assert.equal(panel.ownerPilotStartAvailable, false);
    assert.deepEqual(
      Object.keys(panel).filter((k) => /claude|suspend/i.test(k)),
      ["ownerPilotClaudeHandover"],
      "the host cannot read the suspension",
    );
    // Pilot commands are never claimed by the suspension: the ordinary path's
    // own pilot rule refuses them (timeless, so the rule's own refusal).
    await second.emit("pilot command while suspended");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    await second.emit("real-shaped owner source");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    assert.equal(h.ledger(), null);
    // The trusted withdrawal ends the record, but the suspension was fixed at
    // composition: the anchor chat stays fenced — silently now — until a
    // reload, although the pilot entries are available again.
    await h.withdraw();
    const withdrawn = await h.snapshot();
    assert.equal(withdrawn.ownerPilotStartAvailable, true);
    assert.equal(withdrawn.ownerPilotClaudeHandover, undefined);
    assert.deepEqual(Object.keys(withdrawn).filter((k) => /claude|suspend/i.test(k)), []);
    await second.emit("new source after the withdrawal");
    await managedChecks(h, second, { model: 0, sends: 1 });
    assert.equal(h.legacy.length, 0);
    await h.close(second);
    const reloaded = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
      p: [rawEvent("om_reload", "ordinary after the reload")],
    });
    assert.match(reloaded.claudeDiagnostic(), /differs from the owner pilot anchor/);
    await reloaded.emit("new source after the reload");
    await sleep(300);
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /ordinary after the reload/);
    assert.equal(h.f.counts.sends, 1);
    await h.close(reloaded);
  },
);
test(
  "REVIEW M3 desired: after the trusted withdrawal a target the refused composition suspended is released without a reload — the record it was protecting is gone",
  {
    timeout: 300000,
    todo: "19eef41: suspendedClaudeRouting (main.mjs) reads ownerPilotHandoverInEffect once at composition and never again, so a target occupied only by the handover stays fenced after the withdrawal until the plugin reloads",
  },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    await h.decide();
    const proof = h.proof(first);
    await h.close(first);
    const second = await h.activate(h.proposal(proof, { chatId: "oc_other" }), {
      p: [rawEvent("om_after", "ordinary after the withdrawal")],
    });
    await h.withdraw();
    await second.emit("new source after the withdrawal");
    await sleep(300);
    assert.equal(h.legacy.length, 1);
    assert.match(h.legacy[0].text, /ordinary after the withdrawal/);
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
  "REVIEW-FACT M6 managed entry, live route: concurrent trusted clicks — a double decision appends nothing, two withdrawals and a crossing decision commit exactly one withdrawal and refuse the others as ordinary conflicts; the route drained once, the writer is intact (the next decision commits, close settles), and new sources then take the ordinary path",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const entry = await h.decide();
    const proof = h.proof(first);
    await h.close(first);
    const timely = entry.notBefore + 1000;
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_new1", "Remember WORD-concurrent. Reply OK.", { createdAt: timely }),
        rawEvent("om_new2", "ordinary after the crossing"),
      ],
    });
    await second.emit("new source");
    await managedChecks(h, second, { model: 1, sends: 1 });
    assert.deepEqual(h.ledger().claims, ["om_new1"]);
    // A double decision while in effect: both refused before any write.
    assert.deepEqual(
      await Promise.all([h.decide(), h.decide()].map(outcome)),
      ["owner_pilot_handover_in_effect", "owner_pilot_handover_in_effect"],
    );
    // Two withdrawals and a decision at once.
    const crossed = await Promise.all([h.withdraw(), h.withdraw(), h.decide()].map(outcome));
    assert.deepEqual(
      [...crossed].sort(),
      ["ok", "owner_pilot_handover_in_effect", "owner_pilot_handover_not_in_effect"],
    );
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
    // second entry, and close() drains cleanly.
    assert.equal(await outcome(h.decide()), "ok");
    assert.equal(second.store.snapshot().ownerPilotClaudeHandover.handovers.length, 2);
    await h.close(second);
  },
);

// SW1 (1d90e4c): the switch step asks the running candidate's own handler, so
// the switch stage's candidate is activated before the handover exists. With the
// proposal sealed and no decision in effect the route is refused at composition
// and the anchor chat takes the ordinary path (M5); the trusted decision
// appended in that same activation composes nothing — the owner's next text
// still takes the ordinary path — and only a new activation with the record in
// effect composes the route (M4). The formal entry activates a stage's candidate
// once (candidate-attempt.json, wx; see claude-handover-switch-review S4), so
// through owner-pilot-entry the route composes in the NEXT stage's candidate,
// never by restarting the switch stage's.
test(
  "REVIEW-FACT SW1 managed entry: the switch stage's candidate never carries the Claude route — the trusted decision appended in the activation that was refused 'not in effect' composes nothing without a restart, and the next activation with the record in effect composes it",
  { timeout: 420000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await managed(t);
    const first = await h.activate(null);
    const proof = h.proof(first);
    await h.close(first);
    const second = await h.activate(h.proposal(proof), {
      p: [
        rawEvent("om_before", "Remember WORD-before. Reply OK."),
        rawEvent("om_after", "Remember WORD-after. Reply OK."),
      ],
    });
    assert.match(second.claudeDiagnostic(), /not in effect/);
    assert.equal(h.ledger(), null);
    await second.emit("before the decision");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.deepEqual(h.legacy.map((l) => l.text.match(/WORD-[a-z]+\./)?.[0]), ["WORD-before."]);
    // The switch step: the trusted writer appends while this candidate runs.
    const entry = await h.decide();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(h.ledger(), null, "the decision composed no route");
    assert.equal(h.sendRequests().length, 0, "and announced no suspension: the target was never occupied");
    const live = h.proof(second);
    await second.emit("after the decision, same activation");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.equal(h.legacy.length, 2, "the owner's next text still takes the ordinary path");
    assert.match(h.legacy[1].text, /WORD-after\./);
    await h.close(second);
    assert.equal(h.ledger(), null);
    // The next activation with the record in effect composes the route.
    const third = await h.activate(h.proposal(live), {
      p: [rawEvent("om_switched", "Remember WORD-switched. Reply OK.", { createdAt: entry.notBefore + 1000 })],
    });
    await third.emit("after the restart");
    await managedChecks(h, third, { model: 1, sends: 1 });
    assert.equal(h.legacy.length, 2);
    assert.deepEqual(h.ledger().claims, ["om_switched"]);
    assert.deepEqual(h.ledger().turns, ["completed"]);
    await h.close(third);
  },
);

// SW2: the same-instance trusted switch re-dispatched after SW1. One
// activation carries the pre-decision candidate (no inEffect). Before the
// trusted decision commits, nothing is claimed: the anchor chat is ordinary,
// no route ledger, no model, no notice. After it — in this activation, with no
// restart — the route must be the anchor chat's only server, exactly once,
// while the time fences, the pilot refusals and the other private chat stay as
// they are and a second decision appends nothing. The steps are released in
// order, so the raw events below are in emission order; the timely source
// carries a future create_time because the time fence has no upper bound and
// the decision's notBefore is unknown before the activation.
test(
  "REVIEW SW2 desired managed entry, same instance: before the trusted decision nothing is claimed; after it, without a restart, the anchor chat's timely source turns exactly once on the Claude route and never takes the ordinary path again, pilot commands and old entries stay refused, sealed/old/timeless sources stay fenced, the other private chat stays ordinary, a second decision appends nothing",
  {
    timeout: 420000,
    todo: "1d90e4c: the trusted decision in the switch stage's activation composes no route; the anchor chat's next source still takes the ordinary path until a restart with a candidate derived in effect (SW1)",
  },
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
    // (1) Nothing is claimed before the decision commits.
    await second.emit("before the decision");
    await managedChecks(h, second, { model: 0, sends: 0 });
    assert.deepEqual(h.legacy.map((l) => l.text.match(/WORD-[a-z]+\./)?.[0]), ["WORD-before."]);
    assert.equal(h.ledger(), null);
    assert.equal(h.sendRequests().length, 0);
    const entry = await h.decide();
    assert.equal((await h.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(h.sendRequests().length, 0, "the target was never occupied by another route: no suspension to announce");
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
    await assert.rejects(h.decide(), (error) => error.code === "owner_pilot_handover_in_effect");
    assert.deepEqual(second.store.snapshot().ownerPilotClaudeHandover.handovers, [entry]);
    await h.close(second);
  },
);
