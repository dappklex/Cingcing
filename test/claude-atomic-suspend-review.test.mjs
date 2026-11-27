// Independent review of the atomic Claude proposal's failure boundary
// (501db7c): what a proposal that names no readable project does to the
// projects it does not name. The composition is the real createAtomicPlugin
// with the isolated Feishu stand-in; no model, Claude CLI, Feishu or host is
// reached (the proposal is refused before any launch).
//
// A/B contract: the FACT pins the suspend-all behaviour; the desired test
// (todo) states the expectation that an unreadable proposal never touches an
// unrelated project and is either refused or visible, and must pass once the
// todo flag is removed. Skipped on commits whose createAtomicPlugin admits no
// managedClaudeRouting key (855a67a).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../src/core.mjs";
import { createAtomicPlugin } from "../src/main.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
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
// Shape-valid and never launched: the proposal is refused before any launch.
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
    steps = [];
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
    ledgerExists: () => existsSync(join(f.domain.actualRoot, "managed-claude.sqlite")),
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
      let instance;
      try {
        instance = await plugin.ready;
      } catch (error) {
        if (error?.code === "atomic_capability_unavailable") {
          // close() returns the rejected ready promise on those commits.
          await plugin.close().catch(() => {});
          return { unsupported: error.code };
        }
        throw error;
      }
      await instance.recovery;
      await eventually(() => f.callbacks.length >= before + 2, "both connections");
      const pg = gates[gates.length - 2],
        qg = gates[gates.length - 1];
      return {
        plugin,
        instance,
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

// Proposals from which no project id can be read.
const nameless = [
  ["no projects key", { profile }],
  ["empty projects", { projects: [], profile }],
  ["projects not a list (the code comment promises a single binding object is read as a one-element list; the code only reads a string)", { projects: { ...target }, profile }],
];
// Proposals that name their project readably even though the route refuses them.
const named = [
  ["a malformed entry", { projects: [{ projectId: target.projectId }], profile }],
  ["a project id string", { projects: target.projectId, profile }],
  ["a non-Claude profile", { projects: [target], profile: { ...profile, provider: "codex" } }],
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
  "REVIEW-FACT A1: an atomic Claude proposal that names no project suspends every active Feishu project: the unrelated project's owner text is swallowed too, with no terminal input, no reply, no ledger and a ready worker",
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
        // Both callbacks settled; neither project's terminal received the
        // owner's text, and nothing else happened anywhere. The unrelated
        // project q was never named by the proposal.
        assert.deepEqual(h.legacy.slice(legacyBefore), [], label);
        assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
        // Nothing durable records the suspension: the route ledger is not
        // even opened for a proposal that never composed, and nothing reads
        // the route's status() ("suspended" with the refusal code).
        assert.equal(h.ledgerExists(), false, label);
      } finally {
        await a.plugin.close();
      }
    }
  },
);

// Verified behaviour to keep: once the proposal names its project readably,
// the refusal is confined to it. (Still silent for that project's owner.)
test(
  "REVIEW-FACT A2: a refused proposal that names its project suspends only that project: the unrelated project's owner text reaches its terminal",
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
      } finally {
        await a.plugin.close();
      }
    }
  },
);

test(
  "REVIEW A1 desired: a proposal that names no project never touches an unrelated project: the other project's owner text reaches its terminal, and the refusal is visible to the host (or the activation is refused before it)",
  { timeout: 180000, todo: "501db7c: suspendedClaudeRouting suspends every active Feishu project when the proposal names none, answers ignored for all of them and nothing reads status()" },
  async (t) => {
    const h = await harness(t);
    for (const [index, [label, proposal]] of nameless.entries()) {
      const legacyBefore = h.legacy.length;
      const a = await h.activate(proposal, {
        p: [privateEventFor("om_a1d_p_" + index, "target private request")],
        q: [privateEventFor("om_a1d_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
      });
      if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
      try {
        await a.emit("p", 1);
        await a.emit("q", 1);
        // The unrelated project keeps its ordinary path.
        assert.deepEqual(
          h.legacy.slice(legacyBefore).map((l) => l.terminal),
          ["tq"],
          label,
        );
      } finally {
        await a.plugin.close();
      }
    }
  },
);
