// What a refused atomic Claude proposal does to the projects it names. The
// composition is the real createAtomicPlugin with the isolated Feishu
// stand-in; no model, Claude CLI, Feishu or host is reached. Since the
// persistent handover, a named project the route never occupied takes the
// ordinary path exactly as before the proposal; a project the route occupied
// before (ledger rows, or a handover in effect) is suspended visibly: fenced,
// never executed, never returned to the ordinary path, the owner told once.
// Pilot commands are never claimed by a suspension, so an unauthorized
// proposal never truncates the running pilot.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createProject } from "../src/core.mjs";
import { createAtomicPlugin } from "../src/main.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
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

const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const other = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };
// Shape-valid; its executable does not exist, so the composition refuses it.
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
// Proposals that name verifiable targets although the route refuses them.
const named = [
  ["a non-Claude profile", { projects: [target], profile: codexProfile }],
  ["a wrong owner", { projects: [{ ...target, ownerId: "FAKE-OWNER-OTHER" }], profile }],
  [
    "a verifiable target beside a malformed entry",
    { projects: [target, { projectId: other.projectId }], profile: codexProfile },
  ],
];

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
    // The isolated REST recorder: the suspension's visible notice is the
    // only send a refused composition can make.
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
  // Every diagnostic of an activated instance is captured from its
  // composition on: the composition's own refusal and, per occupied target,
  // the fence's line (written when the first fenced source arrives). The
  // original console.error returns with the test.
  const originalError = console.error;
  const capture = (...args) => {
    diagnostics.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });
  return {
    legacy,
    outbound,
    ledgerPath,
    ledgerExists: () => existsSync(ledgerPath),
    // Ledger rows a formerly composed route left for a project.
    async seedClaim(projectId, messageId) {
      const ledger = new ConversationStore(ledgerPath, { claudeRouting: true });
      try {
        // The rows a composed route writes before its first claim.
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
      console.error = capture;
      let instance;
      try {
        instance = await plugin.ready;
      } catch (error) {
        if (error?.code === "atomic_capability_unavailable") {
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
        claudeDiagnostic: () => diagnostics.filter((d) => /Claude 私聊/.test(d)).at(-1) ?? null,
        // Every Claude diagnostic so far, in order: the composition's own line
        // and, per occupied target, the fence's.
        claudeDiagnostics: () => diagnostics.filter((d) => /Claude 私聊/.test(d)),
        snapshot: () => f.handlers.get("snapshot")({}),
        forget() {
          f.handle = null;
        },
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

test("a refused proposal that names verifiable targets never silences a project it never occupied: both owners' texts reach their terminals through the ordinary path, no ledger, a diagnostic", { timeout: 240000 }, async (t) => {
  const h = await harness(t);
  for (const [index, [label, proposal]] of named.entries()) {
    const legacyBefore = h.legacy.length;
    const a = await h.activate(proposal, {
      p: [privateEventFor("om_s1_p_" + index, "target private request")],
      q: [privateEventFor("om_s1_q_" + index, "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
    });
    if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
    try {
      await a.emit("p", 1);
      await a.emit("q", 1);
      assert.deepEqual(h.legacy.slice(legacyBefore).map((l) => l.terminal), ["t", "tq"], label);
      assert.match(h.legacy.slice(legacyBefore)[0].text, /"text":"target private request"/, label);
      assert.equal(a.instance.store.snapshot().worker.status, "ready", label);
      assert.equal(h.ledgerExists(), false, label);
      assert.match(a.claudeDiagnostic() ?? "", /仅挂起提案中归属可验证的项目 p/, label);
      assert.deepEqual(h.outbound, [], label);
    } finally {
      await a.plugin.close();
    }
  }
});

test("an unopenable profile is refused at composition and the owner's first text takes the ordinary path: nothing is claimed, nothing is sent, close() settles", { timeout: 180000 }, async (t) => {
  const h = await harness(t);
  const a = await h.activate({ projects: [target], profile }, {
    p: [privateEventFor("om_s2_p", "target private request")],
    q: [privateEventFor("om_s2_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
  });
  if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
  try {
    await a.emit("p", 1);
    await a.emit("q", 1);
    assert.deepEqual(h.legacy.map((l) => l.terminal), ["t", "tq"]);
    assert.match(a.claudeDiagnostic() ?? "", /Claude executable unavailable/);
    assert.equal(h.ledgerExists(), false);
    assert.deepEqual(h.outbound, []);
    assert.equal(a.instance.store.snapshot().worker.status, "ready");
  } finally {
    await a.plugin.close().catch(() => {});
    a.forget();
  }
});

test("a target the route occupied before is suspended visibly even without an anchor: its new private source is fenced (no terminal input, no execution), the owner is told once in the same chat, the fence is diagnosed once, the old claim stays denied, the unrelated project is served, and pilot commands are never claimed", { timeout: 180000 }, async (t) => {
  const h = await harness(t);
  await h.seedClaim("p", "om_old_claim");
  const a = await h.activate({ projects: [target], profile }, {
    p: [
      privateEventFor("om_s3_new1", "target private request"),
      privateEventFor("om_s3_new2", "second private request"),
      privateEventFor("om_s3_cmd", "/cingcing-pilot start"),
      privateEventFor("om_old_claim", "redelivered old claim"),
    ],
    q: [privateEventFor("om_s3_q", "unrelated private request", { chat: "oc_other", actor: other.ownerId })],
  });
  if (a.unsupported) return t.skip("createAtomicPlugin admits no Claude proposal on this commit");
  try {
    await a.emit("p", 1);
    await a.emit("p", 2);
    await a.emit("p", 3);
    await a.emit("p", 4);
    await a.emit("q", 1);
    // Only the pilot command and the unrelated project reached a terminal:
    // the suspension never claims pilot commands, and never claims the
    // unrelated project. The fenced sources and the old claim did not.
    assert.deepEqual(h.legacy.map((l) => l.terminal), ["t", "tq"]);
    assert.match(h.legacy[0].text, /cingcing-pilot start/);
    // The owner was told exactly once, in the owner's own private chat.
    await eventually(() => h.outbound.length === 1, "the suspension notice");
    assert.equal(h.outbound[0].data.receive_id, "oc_dm");
    assert.equal(h.outbound[0].params.receive_id_type, "chat_id");
    assert.match(JSON.parse(h.outbound[0].data.content).text, /Claude 私聊路由已暂停/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(h.outbound.length, 1);
    // The refusal is still a composition diagnostic (logged once, not
    // replaced by the fence's line); the ledger keeps only the rows the
    // earlier route wrote.
    const composition = a.claudeDiagnostics().filter((d) => /私聊路由未装配/.test(d));
    assert.equal(composition.length, 1);
    assert.match(composition[0], /Claude executable unavailable/);
    // The target has no trusted anchor, so its whole private chat with the
    // owner is fenced — both fenced sources, one diagnostic line, naming the
    // once-told owner; the unrelated project is never diagnosed.
    const fences = a.claudeDiagnostics().filter((d) => /私聊路由挂起/.test(d));
    assert.deepEqual(fences, [
      "[Cingcing] Claude 私聊路由挂起（managed_claude_unavailable）：被占用目标 p 的新私聊已围栏（无锚：项目 owner 的私聊），owner 已通知一次；其他项目不受影响。",
    ]);
    // The panel's single-project route key stays bound to the anchor: a
    // target without one is visible through the notice and the diagnostic
    // alone (the panel list is not extended).
    assert.equal("ownerPilotClaudeRouting" in (await a.snapshot()), false);
    const db = new DatabaseSync(h.ledgerPath, { readOnly: true });
    try {
      assert.deepEqual(
        db.prepare("SELECT message_id FROM claude_dm_sources").all().map((r) => r.message_id),
        ["om_old_claim"],
      );
    } finally {
      db.close();
    }
    assert.equal(a.instance.store.snapshot().worker.status, "ready");
  } finally {
    await a.plugin.close().catch(() => {});
    a.forget();
  }
});
