// Independent review of the atomic Claude proposal's failure boundary: what a
// refused proposal does to the projects it names and to the projects it does
// not name. The composition is the real createAtomicPlugin with the isolated
// Feishu stand-in; no model, Claude CLI, Feishu or host is reached (501db7c
// refused every proposal here before any launch; 8bbf2c6 composes one whose
// profile cannot open, and that launch never spawns a process).
//
// A/B contract: the FACT pins the behaviour of the reviewed revision; the
// desired test (todo) states the expectation and must pass once the todo flag
// is removed. History: on 501db7c every named project was suspended silently;
// since 19eef41 a named target the route never occupied takes the ordinary
// path (the former A1/A3 desired tests, now met), and a target the route
// occupied before (ledger rows, or a handover in effect) is suspended visibly:
// fenced, the owner told once in the owner's own private chat, pilot commands
// never claimed (A2). The former FACT "被拒组合吞掉所有具名目标来源" flipped by
// that design and is restated below for both kinds of target.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createProject } from "../src/core.mjs";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotHandoverProof } from "../src/managed-owner-pilot-handover.mjs";
import {
  ownerPilotApprovalId,
  ownerRenewalApprovalId,
  ownerSuccessorApprovalId,
  retiredR8Route,
} from "../src/managed-owner-pilot-contract.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const cleanups = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const other = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };
// Shape-valid; its executable does not exist, so a composed route fails at
// composition and never spawns a process.
const profile = {
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable: "/nonexistent/claude",
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract: "unused",
  endpoint: "http://127.0.0.1:9",
};
const codexProfile = { ...profile, provider: "codex" };
const privateEventFor = (messageId, text, { chat = "oc_dm", actor = target.ownerId } = {}) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: actor } },
  message: {
    message_id: messageId,
    chat_id: chat,
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});
const suspensionNotice = /^Claude 私聊路由已暂停（[^（）]+）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。$/;
// 6f68d71 (the Claude lineage's M3 narrowing) fences a suspended route's
// target only in its owner-pilot anchor chat. d2ecae2 and every revision up to
// 86f615a fence an occupied target in every private chat it has.
const ANCHOR_ONLY = /chatId === anchorChat\(projectId\)/.test(
  readFileSync(new URL("../src/main.mjs", import.meta.url), "utf8"),
);

async function harness(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-atomic-suspend-")));
  const legacy = [],
    gates = [],
    steps = [],
    diagnostics = [],
    outbound = [];
  const f = await fixture(t, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    // The isolated REST recorder: a suspension's visible notice is the only
    // send a refused composition can make.
    onRestClient(client) {
      client.im.message.create = async (request) => {
        outbound.push(request);
        return { code: 0, data: { message_id: "om_out" + outbound.length } };
      };
    },
  });
  const store = await f.seed();
  const otherWorkspace = join(base, "workspace-q");
  await mkdir(otherWorkspace);
  await store.transact((s) => {
    s.projects.push(
      createProject({
        id: other.projectId,
        name: "Other",
        workspacePath: otherWorkspace,
        worktreeId: "wq",
        terminalHandle: "tq",
        appId: other.appId,
        ownerId: other.ownerId,
        bootstrapStatus: "delivered",
        introductionEstablished: true,
      }),
    );
  });
  f.values.set("app:q", "FAKE-APP-Q-SECRET");
  f.values.set("token:q", "c".repeat(64));
  const ledgerPath = join(f.domain.actualRoot, "managed-claude.sqlite");
  return {
    base,
    legacy,
    outbound,
    ledgerPath,
    ledgerExists: () => existsSync(ledgerPath),
    // Read-only view of the route ledger while the route holds it open.
    ledger() {
      if (!this.ledgerExists()) return null;
      const db = new DatabaseSync(this.ledgerPath, { readOnly: true });
      const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
      try {
        return {
          claims: rows("SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at"),
          turns: rows("SELECT status FROM managed_turns ORDER BY input_seq").map((r) => r.status),
          dispatches: rows("SELECT code FROM managed_dispatches ORDER BY rowid").map((r) => r.code),
          launches: rows("SELECT state, code FROM managed_launches ORDER BY rowid"),
          processes: rows("SELECT pid FROM managed_processes"),
          reservations: rows("SELECT workspace, launch FROM managed_workspace_reservations"),
          fenced: rows("SELECT message_id AS messageId FROM claude_fenced_sources ORDER BY message_id").map((r) => r.messageId),
        };
      } finally {
        db.close();
      }
    },
    // Ledger rows a formerly composed route left for a project.
    async seedClaim(projectId, messageId) {
      const ledger = new ConversationStore(ledgerPath, { claudeRouting: true });
      try {
        ledger.registerAgent({ projectId, agentId: "claude" });
        ledger.registerChannel({ projectId, channelId: "dm:oc_dm", kind: "private", mainAgentId: "claude" });
        assert.equal(
          ledger.claimClaudeSource({
            projectId,
            channelId: "dm:oc_dm",
            messageId,
            eventId: "evt_" + messageId,
            actorId: target.ownerId,
            claimedAt: 1,
          }),
          true,
        );
      } finally {
        ledger.close();
      }
    },
    // Each activation connects the two active projects in order; a Worker
    // clones its data at start, so every step a connection may deliver is
    // declared here and emit() only releases them in order.
    async activate(claude, { p = [], q = [] } = {}) {
      gates.push(new Int32Array(new SharedArrayBuffer(64)), new Int32Array(new SharedArrayBuffer(64)));
      steps.push(p, q);
      const before = f.callbacks.length;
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
            async workspaces() {
              return [];
            },
            async send(project, text) {
              legacy.push({ terminal: project.terminalHandle, text });
              return { status: "input_accepted" };
            },
          },
        },
      );
      f.handle = plugin;
      // The composition prints its refusal diagnostic on stderr while `ready`
      // settles; keep it for the assertions.
      const originalError = console.error;
      console.error = (...args) => {
        diagnostics.push(args.map(String).join(" "));
      };
      let instance;
      try {
        instance = await plugin.ready;
      } catch (error) {
        console.error = originalError;
        if (error?.code === "atomic_capability_unavailable") {
          // close() returns the rejected ready promise on those commits.
          await plugin.close().catch(() => {});
          return { unsupported: error.code };
        }
        throw error;
      }
      console.error = originalError;
      await instance.recovery;
      await eventually(() => f.callbacks.length >= before + 2, "both connections");
      const pg = gates[gates.length - 2],
        qg = gates[gates.length - 1];
      return {
        plugin,
        instance,
        claudeDiagnostic: () => diagnostics.filter((d) => /Claude 私聊/.test(d)).at(-1) ?? null,
        // The host's panel view (the registered handler runs under the atomic
        // gate, so it settles asynchronously).
        snapshot: () => f.handlers.get("snapshot")(),
        // The fixture closes f.handle after the test; a close the test already
        // ran (and whose rejection it asserted) must not run a second time.
        forget() {
          f.handle = null;
        },
        // Step numbers are 1-based. The acknowledgement proves the ingress
        // callback settled, whatever it decided.
        async emit(projectId, step) {
          const gate = projectId === "p" ? pg : qg;
          Atomics.add(gate, 0, 1);
          Atomics.notify(gate, 0);
          await eventually(
            () => Atomics.load(gate, 4) === step,
            projectId + " ingress " + step + " acknowledgement",
            90000,
          );
        },
      };
    },
  };
}

// Proposals from which no project/owner/application identity triple can be
// read. 501db7c suspended every active Feishu project for all of them;
// 8bbf2c6 refuses the proposal as a whole.
const nameless = [
  ["no projects key", { profile }],
  ["empty projects", { projects: [], profile }],
  ["projects not a list", { projects: { ...target }, profile }],
  ["a project id string", { projects: target.projectId, profile }],
  ["a malformed entry", { projects: [{ projectId: target.projectId }], profile }],
  ["an entry whose owner is not an identity", { projects: [{ ...target, ownerId: "FAKE OWNER" }], profile }],
];
// Proposals that name verifiable targets although the route refuses them.
const named = [
  ["a non-Claude profile", { projects: [target], profile: codexProfile }],
  ["a wrong owner", { projects: [{ ...target, ownerId: "FAKE-OWNER-OTHER" }], profile }],
  ["a verifiable target beside a malformed entry", { projects: [target, { projectId: other.projectId }], profile: codexProfile }],
];

test(
  "REVIEW-FACT A1 (control): without a Claude proposal both owners' private sources reach their own terminals through the ordinary path",
  { timeout: 120000 },
  async (t) => {
    const h = await harness(t);
    const a = await h.activate(null, {
      p: [privateEventFor("om_a1c_p", "target private request")],
      q: [privateEventFor("om_a1c_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
    });
    try {
      await a.emit("p", 1);
      await a.emit("q", 1);
      assert.deepEqual(
        h.legacy.map((l) => l.terminal),
        ["t", "tq"],
      );
      assert.match(h.legacy[0].text, /"text":"target private request"/);
      assert.match(h.legacy[1].text, /"text":"unrelated private request"/);
    } finally {
      await a.plugin.close();
    }
  },
);

test(
  "REVIEW-FACT A1: an atomic Claude proposal that names no verifiable target is refused as a whole: both projects' owner texts reach their terminals through the ordinary path, with a stderr diagnostic, no ledger, no notice and a ready worker",
  { timeout: 180000 },
  async (t) => {
    const h = await harness(t);
    for (const [index, [label, proposal]] of nameless.entries()) {
      const legacyBefore = h.legacy.length;
      const a = await h.activate(proposal, {
        p: [privateEventFor("om_a1_p_" + index, "target private request")],
        q: [privateEventFor("om_a1_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
      });
      if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
      try {
        await a.emit("p", 1);
        await a.emit("q", 1);
        assert.deepEqual(
          h.legacy.slice(legacyBefore).map((l) => l.terminal),
          ["t", "tq"],
          label,
        );
        assert.match(h.legacy.slice(legacyBefore)[0].text, /"text":"target private request"/, label);
        assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
        assert.equal(h.ledgerExists(), false, label);
        assert.deepEqual(h.outbound, [], label);
        // The refusal is a stderr line only.
        assert.match(a.claudeDiagnostic() ?? "", /无法读取出可信目标/, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW-FACT A2 (19eef41, flipped by design): a refused proposal that names verifiable targets the route never occupied silences nobody — both projects' owner texts reach their terminals through the ordinary path, no ledger, no notice, and a stderr diagnostic still names the listed project",
  { timeout: 180000 },
  async (t) => {
    const h = await harness(t);
    for (const [index, [label, proposal]] of named.entries()) {
      const legacyBefore = h.legacy.length;
      const a = await h.activate(proposal, {
        p: [privateEventFor("om_a2_p_" + index, "target private request")],
        q: [privateEventFor("om_a2_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
      });
      if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
      try {
        await a.emit("p", 1);
        await a.emit("q", 1);
        assert.deepEqual(
          h.legacy.slice(legacyBefore).map((l) => l.terminal),
          ["t", "tq"],
          label,
        );
        assert.match(h.legacy.slice(legacyBefore)[0].text, /"text":"target private request"/, label);
        assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
        assert.equal(h.ledgerExists(), false, label);
        assert.deepEqual(h.outbound, [], label);
        assert.match(a.claudeDiagnostic() ?? "", /仅挂起提案中归属可验证的项目 p/, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  `REVIEW-FACT A2 occupied (19eef41; 6f68d71 narrowed by M3): a refused proposal naming a target the route occupied before (ledger rows) ${ANCHOR_ONLY ? "without an owner-pilot anchor fences nothing — the owner's two new private sources and even the pilot command reach the terminal through the ordinary path, no notice is sent, only the old claim stays denied, and the panel names no target — the suspension is a stderr line only" : "suspends it visibly — the owner's new private sources are fenced with no terminal input, the owner is told once in the owner's own private chat only, a stranger's private source never reaches a terminal (dropped as not the owner's, on every revision), pilot commands are never claimed, the unrelated project is served"}; after a reload without the proposal the target is back on the ordinary path and the old claim stays denied`,
  { timeout: 240000 },
  async (t) => {
    const h = await harness(t);
    await h.seedClaim("p", "om_old_claim");
    const a = await h.activate({ projects: [target], profile }, {
      p: [
        privateEventFor("om_s3_new1", "target private request"),
        privateEventFor("om_s3_new2", "second private request"),
        privateEventFor("om_s3_stranger", "stranger", { chat: "oc_stranger", actor: "ou_stranger" }),
        privateEventFor("om_s3_cmd", "/cingcing-pilot start"),
        privateEventFor("om_old_claim", "redelivered old claim"),
      ],
      q: [privateEventFor("om_s3_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
    });
    if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
    try {
      await a.emit("p", 1);
      if (ANCHOR_ONLY) {
        // Nothing is fenced by the suspension: the owner's two new private
        // sources and the pilot command take the ordinary path (the stranger's
        // source is not the owner's — incomingAuthorized drops it on every
        // revision, fenced or not); no notice is ever sent.
        await a.emit("p", 2);
        await a.emit("p", 3);
        await a.emit("p", 4);
        await a.emit("q", 1);
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(h.outbound, [], "no notice");
        assert.deepEqual(h.legacy.map((l) => l.terminal), ["t", "t", "t", "tq"]);
        assert.match(h.legacy[0].text, /target private request/);
        assert.match(h.legacy[1].text, /second private request/);
        assert.match(h.legacy[2].text, /cingcing-pilot start/);
        assert.match(h.legacy[3].text, /"text":"unrelated private request"/);
        assert.match(a.claudeDiagnostic() ?? "", /Claude executable unavailable/);
        assert.deepEqual(h.ledger().claims.map((c) => c.messageId), ["om_old_claim"]);
        assert.deepEqual(h.ledger().fenced, []);
        assert.equal(a.instance.store.snapshot().worker.status, "ready");
        // The panel names no target without an owner-pilot anchor on either
        // lineage: the suspension is visible nowhere but the stderr line.
        assert.equal((await a.snapshot()).ownerPilotClaudeRouting, undefined);
        return;
      }
      // The first fenced owner source carries the notice: to the owner's own
      // chat, as a chat_id message, and nothing else happens.
      await eventually(() => h.outbound.length === 1, "the suspension notice");
      assert.equal(h.outbound[0].params.receive_id_type, "chat_id");
      assert.equal(h.outbound[0].data.receive_id, "oc_dm");
      assert.match(JSON.parse(h.outbound[0].data.content).text, suspensionNotice);
      assert.equal(h.legacy.length, 0);
      await a.emit("p", 2);
      await a.emit("p", 3);
      await a.emit("p", 4);
      await a.emit("q", 1);
      assert.equal(h.outbound.length, 1, "one notice");
      // Only the pilot command and the unrelated project reached a terminal.
      assert.deepEqual(h.legacy.map((l) => l.terminal), ["t", "tq"]);
      assert.match(h.legacy[0].text, /"text":"cingcing-pilot start"|cingcing-pilot start/);
      assert.match(h.legacy[1].text, /"text":"unrelated private request"/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(h.outbound.length, 1);
      assert.match(a.claudeDiagnostic() ?? "", /Claude executable unavailable/);
      // The ledger keeps only the rows the earlier route wrote.
      assert.deepEqual(h.ledger().claims.map((c) => c.messageId), ["om_old_claim"]);
      assert.deepEqual(h.ledger().fenced, []);
      assert.equal(a.instance.store.snapshot().worker.status, "ready");
      assert.equal((await a.snapshot()).ownerPilotClaudeRouting, undefined);
    } finally {
      await a.plugin.close().catch(() => {});
      a.forget();
    }
    // A reload without the proposal: the suspension was that composition's;
    // the residual claim alone keeps the old source denied and nothing else.
    const reloaded = await h.activate(null, {
      p: [
        privateEventFor("om_old_claim", "redelivered old claim after the reload"),
        privateEventFor("om_after_reload", "ordinary after the reload"),
      ],
    });
    await reloaded.emit("p", 1);
    await reloaded.emit("p", 2);
    assert.deepEqual(h.legacy.slice(2).map((l) => l.terminal), ["t"]);
    assert.match(h.legacy[2].text, /"text":"ordinary after the reload"/);
    assert.equal(h.outbound.length, 1);
    assert.equal(reloaded.instance.store.snapshot().worker.status, "ready");
    await reloaded.plugin.close();
    reloaded.forget();
  },
);

test(
  "REVIEW-DESIRED A2 occupied: an occupied target without an owner-pilot anchor is suspended visibly — its owner's new private sources are fenced and the owner told once, as a target with an anchor is",
  { timeout: 240000, todo: ANCHOR_ONLY },
  async (t) => {
    // On d2ecae2 and every revision through 86f615a this is the FACT above.
    if (!ANCHOR_ONLY) return t.skip("met: the suspended route fences every private chat of an occupied target");
    const h = await harness(t);
    await h.seedClaim("p", "om_old_claim");
    const a = await h.activate({ projects: [target], profile }, {
      p: [
        privateEventFor("om_d_new1", "target private request"),
        privateEventFor("om_d_new2", "second private request"),
      ],
    });
    if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
    try {
      await a.emit("p", 1);
      await a.emit("p", 2);
      assert.equal(h.outbound.length, 1, "the suspension notice");
      assert.equal(h.legacy.length, 0, "the occupied target's private sources are fenced");
      assert.equal(h.ledger().fenced.length, 2);
    } finally {
      await a.plugin.close().catch(() => {});
      a.forget();
    }
  },
);

test(
  "REVIEW-FACT A2 (bounds): a refused proposal naming an unknown project, or both never-occupied projects, silences nobody; the diagnostic lists what it names",
  { timeout: 180000 },
  async (t) => {
    const h = await harness(t);
    const cases = [
      ["an unknown project", { projects: [{ projectId: "zzz", ownerId: "x", appId: "y" }], profile: codexProfile }, ["t", "tq"], /zzz/],
      ["both projects", { projects: [target, other], profile: codexProfile }, ["t", "tq"], /p, q/],
    ];
    for (const [index, [label, proposal, served, diagnostic]] of cases.entries()) {
      const legacyBefore = h.legacy.length;
      const a = await h.activate(proposal, {
        p: [privateEventFor("om_a2b_p_" + index, "target private request")],
        q: [privateEventFor("om_a2b_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
      });
      if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
      try {
        await a.emit("p", 1);
        await a.emit("q", 1);
        assert.deepEqual(
          h.legacy.slice(legacyBefore).map((l) => l.terminal),
          served,
          label,
        );
        assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
        assert.match(a.claudeDiagnostic() ?? "", diagnostic, label);
        assert.deepEqual(h.outbound, [], label);
        assert.equal(h.ledgerExists(), false, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW-FACT A3 (19eef41): a profile whose executable cannot be opened is refused at composition (diagnostic: Claude executable unavailable; no ledger, no claim, no notice, close() settles) and a never-occupied named project keeps the ordinary path: both owners' texts reach their terminals",
  { timeout: 180000 },
  async (t) => {
    const h = await harness(t);
    const a = await h.activate({ projects: [target], profile }, {
      p: [privateEventFor("om_a3_p", "target private request")],
      q: [privateEventFor("om_a3_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
    });
    if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
    try {
      await a.emit("p", 1);
      await a.emit("q", 1);
      assert.deepEqual(h.legacy.map((l) => l.terminal), ["t", "tq"]);
      assert.match(h.legacy[0].text, /"text":"target private request"/);
      assert.match(a.claudeDiagnostic() ?? "", /Claude executable unavailable/);
      assert.equal(h.ledgerExists(), false);
      assert.deepEqual(h.outbound, []);
      assert.equal(a.instance.store.snapshot().worker.status, "ready");
    } finally {
      await a.plugin.close().catch(() => {});
      a.forget();
    }
  },
);

// The owner-pilot project: since 326ffb9 the route refuses it at composition
// unless the proposal carries a handoff record, and since 912b94f it enters
// only while the persistent handover record is in effect. Pinned at the
// routing unit with a stand-in Core; the executable only has to exist (no
// turn runs here).
const unitProfile = { ...profile, executable: realpathSync(process.execPath) };
const pilotAnchor = {
  approvalId: "owner_pilot",
  projectId: target.projectId,
  chatId: "oc_dm",
  appId: target.appId,
  ownerId: target.ownerId,
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
};
// A Core activation that reached the normal closed disposition: every source
// admitted with its receipt.
const closedPilotRoute = (approvalId, activationId) => ({
  approvalId,
  activationId,
  state: "blocked",
  code: "closed",
  scope: { projectId: target.projectId },
  sources: [
    {
      state: "admitted",
      dispatchId: "dispatch_" + activationId,
      sourceKey: "om_" + activationId,
      eventId: "evt_" + activationId,
    },
  ],
});
// The retired R8 shape: Core still enabled, SQLite already revoked.
const r8OperationId =
  "successor.1700000000000." + "b".repeat(64) + ".123e4567-e89b-42d3-a456-426614174000." + "c".repeat(64);
const r8EnabledRoute = {
  approvalId: ownerRenewalApprovalId,
  activationId: r8OperationId,
  state: "enabled",
  code: "enabled",
  scope: { projectId: target.projectId },
  sources: [{ state: "pending", sourceKey: "om_r8", eventId: "evt_r8" }],
};
const pilotSnapshots = {
  "last Core activation still enabled": {
    ownerPilotSuccessor: { operationId: "op1" },
    ownerPilotRenewal: { operationId: r8OperationId },
    managedRuntimeRoutes: {
      activations: [
        closedPilotRoute(ownerPilotApprovalId, "op0"),
        closedPilotRoute(ownerSuccessorApprovalId, "op1"),
        r8EnabledRoute,
      ],
    },
  },
  "only part of the pilot activations closed": {
    managedRuntimeRoutes: {
      activations: [
        closedPilotRoute(ownerPilotApprovalId, "op0"),
        { ...closedPilotRoute(ownerSuccessorApprovalId, "op1"), state: "enabled", code: "enabled" },
      ],
    },
  },
  "all pilot activations closed, no handover record": {
    managedRuntimeRoutes: {
      activations: [
        closedPilotRoute(ownerPilotApprovalId, "op0"),
        closedPilotRoute(ownerSuccessorApprovalId, "op1"),
      ],
    },
  },
};
async function composePilot(extra = {}, { anchor = pilotAnchor, handoff } = {}) {
  const workspacePath = mkdtempSync(join(tmpdir(), "claude-pilot-unit-"));
  cleanups.push(() => import("node:fs/promises").then((fs) => fs.rm(workspacePath, { recursive: true, force: true })));
  const snapshot = {
    projects: [{ id: target.projectId, status: "active", brand: "feishu", workspacePath, ...target }],
    managedRuntimeRoutes: { activations: [] },
    ...(anchor ? { ownerPilotLedger: anchor } : {}),
    ...extra,
  };
  const core = { snapshot: () => snapshot, subscribeCommitted: () => () => {} };
  const file = join(workspacePath, "managed-claude.sqlite");
  const route = await startManagedClaudeRouting({
    file,
    core,
    projects: [handoff ? { ...target, handoff } : target],
    profile: unitProfile,
  });
  return { route, snapshot, file };
}
test(
  "REVIEW-FACT A4: a proposal that names the owner-pilot project without a handoff proof is refused at composition and no ledger opens; with a proof but no trusted decision it is refused as well; the same proposal without the anchor composes active",
  { timeout: 60000 },
  async () => {
    let refused;
    await assert.rejects(composePilot(), (error) => {
      refused = error;
      return true;
    });
    assert.match(refused?.message ?? "", /explicit Claude handoff record/);
    const closed = pilotSnapshots["all pilot activations closed, no handover record"];
    const proof = ownerPilotHandoverProof({ ownerPilotLedger: pilotAnchor, ...closed }, target.projectId);
    await assert.rejects(composePilot(closed, { handoff: proof }), /not in effect/);
    // No ledger was opened for the refused compositions.
    const control = await composePilot({}, { anchor: null });
    try {
      assert.equal(control.route.status(target.projectId).status, "active");
      assert.equal(control.route.claims(target.projectId, "oc_dm", "om_a4c"), true);
      assert.equal(existsSync(control.file), true);
    } finally {
      await control.route.close();
    }
  },
);

test(
  "REVIEW-FACT H1b: with the last Core pilot activation still enabled (SQLite revoked) no proof can be derived, a proof sealed against the closed shape is refused, although the host's successor predicate (retiredR8Route) is truthy",
  { timeout: 60000 },
  async () => {
    const r8 = pilotSnapshots["last Core activation still enabled"];
    // The host would offer a successor pilot turn here; that is not a
    // settlement and must never read as one for the Claude route.
    assert.ok(retiredR8Route(r8, r8OperationId));
    assert.throws(
      () => ownerPilotHandoverProof({ ownerPilotLedger: pilotAnchor, ...r8 }, target.projectId),
      (error) => error.code === "OWNER_PILOT_ROUTE_NOT_CLOSED" && /not formally closed/.test(error.message),
    );
    // A proof sealed against the closed shape does not fit this shape.
    const closedSnapshot = {
      ownerPilotLedger: pilotAnchor,
      ...pilotSnapshots["all pilot activations closed, no handover record"],
    };
    const sealed = ownerPilotHandoverProof(closedSnapshot, target.projectId);
    let refused;
    const outcome = await composePilot(r8, { handoff: sealed }).catch((error) => {
      refused = error;
      return null;
    });
    assert.equal(outcome, null);
    assert.match(refused?.message ?? "", /not formally closed as recorded/);
  },
);

test(
  "REVIEW-FACT H1: only partly closed, or fully closed without a record → refused at composition, no ledger, nothing claimed",
  { timeout: 60000 },
  async () => {
    for (const label of ["only part of the pilot activations closed", "all pilot activations closed, no handover record"]) {
      let refused;
      const outcome = await composePilot(pilotSnapshots[label]).catch((error) => {
        refused = error;
        return null;
      });
      assert.equal(outcome, null, label);
      assert.match(refused?.message ?? "", /explicit Claude handoff record/, label);
    }
  },
);
