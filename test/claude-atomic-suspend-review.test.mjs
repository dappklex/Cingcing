// Independent review of the atomic Claude proposal's failure boundary: what a
// refused proposal does to the projects it names and to the projects it does
// not name. The composition is the real createAtomicPlugin with the isolated
// Feishu stand-in; no model, Claude CLI, Feishu or host is reached (501db7c
// refused every proposal here before any launch; 8bbf2c6 composes one whose
// profile cannot open, and that launch never spawns a process).
//
// A/B contract: the FACT pins the behaviour of the reviewed revision; the
// desired test (todo) states the expectation and must pass once the todo flag
// is removed. FACTs A1/A2 are restated for 8bbf2c6: on 501db7c A1 fails
// (suspend-all) and A2 fails for the string and malformed-entry cases. Tests
// that need the atomic Claude key are skipped on commits whose
// createAtomicPlugin admits no managedClaudeRouting (855a67a).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createProject } from "../src/core.mjs";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { startManagedClaudeRouting, claudeHandoffRecord } from "../src/managed-claude-routing.mjs";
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
// the first turn's open and never spawns a process.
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

async function harness(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-atomic-suspend-")));
  const legacy = [],
    gates = [],
    steps = [],
    diagnostics = [];
  const f = await fixture(t, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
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
  return {
    base,
    legacy,
    diagnostics,
    ledgerPath: join(f.domain.actualRoot, "managed-claude.sqlite"),
    ledgerExists() {
      return existsSync(this.ledgerPath);
    },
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
        };
      } finally {
        db.close();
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
  "REVIEW-FACT A1: an atomic Claude proposal that names no verifiable target is refused as a whole: both projects' owner texts reach their terminals through the ordinary path, with a stderr diagnostic, no ledger and a ready worker",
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
        // The refusal is a stderr line only.
        assert.match(a.claudeDiagnostic() ?? "", /无法读取出可信目标/, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW-FACT A2: a refused proposal that names verifiable targets suspends exactly those projects: the named project's owner text is swallowed with no terminal input, no reply and no ledger, the unrelated project is served, and a stderr diagnostic names the suspended project",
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
          ["tq"],
          label,
        );
        assert.match(h.legacy.at(-1).text, /"text":"unrelated private request"/, label);
        assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
        assert.equal(h.ledgerExists(), false, label);
        assert.match(a.claudeDiagnostic() ?? "", /仅挂起提案中归属可验证的项目 p/, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW-FACT A2 (bounds): a refused proposal naming an unknown project suspends nobody; naming both projects suspends both",
  { timeout: 180000 },
  async (t) => {
    const h = await harness(t);
    const cases = [
      ["an unknown project", { projects: [{ projectId: "zzz", ownerId: "x", appId: "y" }], profile: codexProfile }, ["t", "tq"], /zzz/],
      ["both projects", { projects: [target, other], profile: codexProfile }, [], /p, q/],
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
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW-FACT A3 (326ffb9): a profile whose executable cannot be opened is refused at composition (diagnostic: Claude executable unavailable; no ledger, no claim, close() settles), but the entry then suspends the named project: the owner's text is swallowed with no terminal input and no reply",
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
      assert.deepEqual(h.legacy.map((l) => l.terminal), ["tq"]);
      assert.match(a.claudeDiagnostic() ?? "", /Claude executable unavailable/);
      assert.equal(h.ledgerExists(), false);
      assert.equal(a.instance.store.snapshot().worker.status, "ready");
    } finally {
      await a.plugin.close();
    }
  },
);

// The owner-pilot project: since 326ffb9 the route refuses it at composition
// unless the proposal carries a handoff record, and re-derives eligibility
// from every snapshot. Pinned at the routing unit with a stand-in Core; the
// executable only has to exist (no turn runs here).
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
  "REVIEW-FACT A4 (326ffb9): a proposal that names the owner-pilot project without a handoff record is refused at composition and no ledger opens; the same proposal without the anchor composes active",
  { timeout: 60000 },
  async () => {
    let refused;
    await assert.rejects(composePilot(), (error) => {
      refused = error;
      return true;
    });
    assert.match(refused?.message ?? "", /explicit Claude handoff record/);
    // No ledger was opened for the refused composition (the workspace dir
    // holds only the ledger path that was never created).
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
  "REVIEW-FACT H1b (326ffb9): with the last Core pilot activation still enabled (SQLite revoked) no record can be derived, a record sealed against the closed shape is refused, although the host's successor predicate (retiredR8Route) is truthy",
  { timeout: 60000 },
  async () => {
    const r8 = pilotSnapshots["last Core activation still enabled"];
    // main.mjs:871-873 would offer a successor pilot turn here; that is not
    // a settlement and must never read as one for the Claude route.
    assert.ok(retiredR8Route(r8, r8OperationId));
    assert.throws(() => claudeHandoffRecord(r8, target.projectId), /not formally closed/);
    // A record sealed against the closed shape does not fit this shape.
    const closedSnapshot = {
      ownerPilotLedger: pilotAnchor,
      ...pilotSnapshots["all pilot activations closed, no handover record"],
    };
    const sealed = claudeHandoffRecord(closedSnapshot, target.projectId);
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
  "REVIEW-FACT H1 (326ffb9): only partly closed, or fully closed without a record → refused at composition, no ledger, nothing claimed",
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

test(
  "REVIEW A1 desired: a refused proposal never silences a project: its genuinely new sources take the ordinary path, or the owner is told and the host can read the suspension",
  { timeout: 180000, todo: "326ffb9: a refused proposal with verifiable targets still suspends them silently (no terminal input, no reply); the refusal is a stderr line and status() is never read" },
  async (t) => {
    const h = await harness(t);
    for (const [index, [label, proposal]] of named.entries()) {
      const legacyBefore = h.legacy.length;
      const a = await h.activate(proposal, {
        p: [privateEventFor("om_a1d_p_" + index, "target private request")],
        q: [privateEventFor("om_a1d_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
      });
      if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
      try {
        await a.emit("p", 1);
        await a.emit("q", 1);
        // The unrelated project keeps its ordinary path, and so does the
        // named project for a genuinely new source (nothing was ever claimed
        // for it on this revision).
        assert.deepEqual(
          h.legacy.slice(legacyBefore).map((l) => l.terminal),
          ["t", "tq"],
          label,
        );
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW A3 desired: an unopenable profile is refused before any claim (at composition or staging), so the owner's first text takes the ordinary path and close() settles",
  { timeout: 180000, todo: "326ffb9: the unopenable profile is refused at composition, but createAtomicPlugin then suspends the named projects and the owner's first text is swallowed instead of taking the ordinary path" },
  async (t) => {
    const h = await harness(t);
    const a = await h.activate({ projects: [target], profile }, {
      p: [privateEventFor("om_a3d_p", "target private request")],
      q: [privateEventFor("om_a3d_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
    });
    if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
    try {
      await a.emit("p", 1);
      await a.emit("q", 1);
      assert.deepEqual(
        h.legacy.map((l) => l.terminal),
        ["t", "tq"],
      );
      assert.equal(h.ledgerExists(), false);
    } finally {
      await a.plugin.close().catch(() => {});
      a.forget();
    }
  },
);

test(
  "REVIEW A4 desired: without an explicit handover record the owner-pilot project is refused at composition (or composed without claiming), so its private sources are never claimed by the Claude route",
  { timeout: 60000 },
  async () => {
    let composed;
    try {
      ({ route: composed } = await composePilot());
    } catch (error) {
      // Refusal at composition is the other acceptable shape.
      assert.match(error.message, /owner pilot|试点|pilot/i);
      return;
    }
    try {
      assert.equal(composed.status(target.projectId).status, "unauthorized");
      assert.equal(composed.claims(target.projectId, "oc_dm", "om_a4d"), false);
      assert.deepEqual(await composed.receive(target.projectId, {}, { appId: target.appId }), { status: "ignored" });
    } finally {
      await composed.close();
    }
  },
);
