// Product-entry regression for the Claude private-chat route: the normal
// Main -> Runtime p2p ingress, the managed ledger and outbox, the real
// Claude Code 2.1.81 CLI against the isolated loopback model, and a Feishu
// stand-in. Nothing here reaches the live gateway or Feishu.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import { STATUS_TAG_RULE, MANAGED_STATUS_TAG_NOTE, trailingStatusTag } from "../src/status-tag.mjs";
import {
  CLAUDE_START_NOTICE_MAX_MS,
  claudeNoticeUuid,
  claudeStartNoticeMs,
  claudeStartNoticeText,
  startManagedClaudeRouting,
} from "../src/managed-claude-routing.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { ownerPilotApprovalId, ownerPilotChannelId } from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest, withdrawOwnerPilotHandover } from "../src/managed-owner-pilot-handover.mjs";

const { activatePlugin } = await import(
  process.env.CINGCING_CLAUDE_TEST_ENTRY
    ? pathToFileURL(process.env.CINGCING_CLAUDE_TEST_ENTRY).href
    : "../src/main.mjs"
);

// The ingress result settles on the durable receipt; the turn it authorized
// is an observation that lands afterwards. Await that observation before any
// outcome read.
const eventually = async (fn, { timeout = 30000, step = 25 } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await fn()) return;
    assert.ok(Date.now() < deadline, "eventually timed out");
    await new Promise((resolve) => setTimeout(resolve, step));
  };
};
const turnSettled = (h, messageId) =>
  eventually(() => h.settled(messageId) !== undefined, { timeout: 60000 });
// A selection file composes without an observer, so no settled record ever
// arrives: the reply itself is the turn's visible completion.
const replyStored = (h, text) =>
  // Exact equality with the body after the trailing status tag is stripped:
  // the wire element is the body, a blank line, and the tag — nothing else.
  eventually(
    () =>
      h.outboundText().some((line) => {
        const tag = trailingStatusTag(line);
        return (tag === null ? line : line.slice(0, line.length - tag.length)).trim() === text;
      }),
    { timeout: 60000 },
  );

// Only the qualified CLI build is accepted, and only against the loopback
// model fixture: ANTHROPIC_BASE_URL is 127.0.0.1 and the key is a placeholder.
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

const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
const profile = (executable, endpoint) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract,
  endpoint,
});

// The anchor project's pilot, formally closed, and the trusted decision in
// effect: the shape test/claude-handover-window.test.mjs seeds, written as
// a freshly loaded Core file accepts it.
const handoverShape = (workspacePath) => {
  const pilotAnchor = {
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
    scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: "ou_owner",
    endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspacePath,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "enr_1",
    sources: [{
      sourceKey: "om_decision_1",
      eventId: "evt_1",
      inputDigest: "d".repeat(64),
      route: "managed",
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dsp_1",
    }],
  };
  return {
    pilotAnchor,
    activation,
    handoff: {
      version: 1,
      anchorDigest: handoverDigest(pilotAnchor),
      activationsDigest: handoverDigest([activation]),
    },
  };
};
// The decision as the next activation reads it from the Core file.
const seedHandover = async (stateFile, workspacePath) => {
  const { pilotAnchor, activation, handoff } = handoverShape(workspacePath);
  const decidedAt = Date.now();
  await writeFile(
    stateFile,
    JSON.stringify({
      ...JSON.parse(await readFile(stateFile, "utf8")),
      ownerPilotLedger: pilotAnchor,
      managedRuntimeRoutes: { version: 1, activations: [activation] },
      ownerPilotClaudeHandover: {
        version: 1,
        projectId: "p",
        handovers: [{
          decidedAt,
          notBefore: decidedAt,
          anchorDigest: handoff.anchorDigest,
          activationsDigest: handoff.activationsDigest,
        }],
      },
    }),
    { mode: 0o600 },
  );
  return handoff;
};

test("binding recovery respects the real Claude route's project ownership through drain", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "claude-binding-")));
  let route, bare, runtime;
  t.after(async () => {
    try {
      await Promise.all([bare?.close(), runtime?.close(), route?.close()]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const file = join(dir, "state.json");
  let core = new Store(file);
  await core.load();
  const projects = [];
  for (const [projectId, ownerId, appId] of [
    ["p", "ou_owner", "cli_fixture"],
    ["selected", "ou_selected", "cli_selected"],
    ["ordinary", "ou_ordinary", "cli_ordinary"],
    ["closing", "ou_closing", "cli_closing"],
  ]) {
    const workspacePath = join(dir, projectId);
    await mkdir(workspacePath);
    const p = createProject({
      id: projectId, name: projectId, ownerId, appId, workspacePath,
      worktreeId: projectId, terminalHandle: "t-" + projectId,
    });
    await core.transact((s) => s.projects.push(p));
    projects.push(p);
  }
  const handoff = await seedHandover(file, projects[0].workspacePath);
  core = new Store(file);
  await core.load();
  route = await startManagedClaudeRouting({
    core,
    file: join(dir, "managed-claude.sqlite"),
    profile: profile(process.execPath, "http://127.0.0.1:1"),
    projects: [
      { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff },
      { projectId: "selected", ownerId: "ou_selected", appId: "cli_selected" },
      { projectId: "closing", ownerId: "ou_closing", appId: "cli_closing" },
    ],
  });
  const probed = [];
  const orca = {
    async terminals(p) {
      probed.push(p.id);
      return [{ handle: p.terminalHandle, worktreeId: p.worktreeId, agentIdentity: p.harness }];
    },
    async listWorkerTerminals() {
      return { workerTerminals: new Set(), autoAllowed: true };
    },
  };
  bare = new Runtime({ store: core, orca });
  runtime = new Runtime({ store: core, orca, claudeRouting: route });
  const command = (id) => runtime.resolveBindingFollow(id, { trigger: "command" });
  const healthy = { status: "superseded", reason: "healthy" };
  const managed = { status: "refused", code: "managed" };
  assert.equal(route.status("p").status, "active");
  assert.equal(route.status("selected").status, "active");
  assert.deepEqual(await bare.resolveBindingFollow("ordinary", { trigger: "command" }), healthy);
  assert.deepEqual(await command("ordinary"), healthy);
  assert.deepEqual(await command("p"), managed);
  assert.deepEqual(await command("selected"), managed);
  assert.deepEqual(probed, ["ordinary", "ordinary"]);
  await route.withdraw("selected");
  assert.deepEqual(await command("selected"), healthy);
  await route.withdraw("p");
  // A successful drain precedes the durable anchor withdrawal.
  assert.deepEqual(await command("p"), managed);
  await core.transact((s) => withdrawOwnerPilotHandover(s, "p", Date.now()));
  assert.deepEqual(await command("p"), healthy);
  assert.deepEqual(await command("closing"), managed);
  await route.close();
  assert.deepEqual(await command("closing"), healthy);
});

for (const suspendedLedger of ["absent", "fenced", "claimed", "unreadable"]) {
  test(`direct suspended Claude route preserves binding ownership when ledger state is ${suspendedLedger}`, async (t) => {
    const h = await harness(t, { file: true, handover: true, suspendedLedger });
    const { runtime, store } = h.instance;
    const probes = [];
    runtime.orca.terminals = async (project) => {
      probes.push(project.id);
      return [{
        handle: project.id === "q" ? "successor" : project.terminalHandle,
        agentIdentity: project.harness,
        worktreeId: project.worktreeId,
        worktreePath: project.workspacePath,
        executionHostId: "local",
        connected: true,
        writable: true,
        ptyId: "pty",
        incarnationId: "inc",
      }];
    };
    runtime.orca.listWorkerTerminals = async () => ({
      workerTerminals: new Set(),
      autoAllowed: true,
    });
    const command = (id) => runtime.resolveBindingFollow(id, { trigger: "command" });
    const managed = { status: "refused", code: "managed" };
    if (suspendedLedger === "unreadable") {
      const unavailable = { status: "refused", code: "binding_follow_ownership_unavailable" };
      assert.deepEqual(await command("p"), unavailable);
      assert.deepEqual(await command("q"), unavailable);
      assert.deepEqual(probes, []);
      return;
    }

    if (suspendedLedger === "claimed") {
      // The residual already guards this project's old sources even though
      // the suspended proposal names only the anchor.
      assert.deepEqual(await command("p"), managed);
      assert.deepEqual(await command("q"), managed);
      assert.deepEqual(probes, []);
      return;
    }
    const [anchor, ordinary] = await Promise.allSettled([
      command("p"),
      h.receive("om_rebind_q", "/rebind", {
        app: "cli_other", actor: "ou_other", chat: "oc_q",
      }),
    ]);
    assert.deepEqual(
      [anchor, ordinary].map((result) =>
        result.status === "fulfilled" ? result.value : result.reason?.message),
      [managed, { status: "received" }],
    );
    assert.equal(runtime.project("q").terminalHandle, "successor");
    assert.deepEqual(probes, ["q"]);
    assert.deepEqual(h.privateInputs.map((input) => input.terminal), ["successor"]);
    await store.transact((s) => withdrawOwnerPilotHandover(s, "p", Date.now()));
    assert.deepEqual(await command("p"), suspendedLedger === "fenced"
      ? managed
      : { status: "superseded", reason: "healthy" });
  });
}

// What a file is, physically and byte for byte.
const fileShape = async (file) => {
  const shape = await stat(file, { bigint: true });
  return {
    sha: createHash("sha256").update(await readFile(file)).digest("hex"),
    ino: String(shape.ino),
    size: Number(shape.size),
    mtime: String(shape.mtimeNs),
  };
};

async function harness(
  t,
  {
    file = false,
    executable = claudeExecutable,
    reply,
    turnTimeoutMs,
    handover = false,
    suspendedLedger,
    // The start-notice threshold defaults to never firing inside this
    // harness: every pre-existing pin counts its outbound messages exactly.
    // (The option's own upper bound — never reached here.)
    startNoticeMs = CLAUDE_START_NOTICE_MAX_MS,
    failStartNotice = false,
    // Refuse every blocked-tagged notice send (the failure-notice lane): the
    // route must report the refusal, not swallow it into a success shape.
    failNotice = false,
    // Hold the start-notice send open until the test releases it: the reply
    // path must wait for that send to settle before it delivers.
    deferStartNotice = false,
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-claude-entry-"));
  const t0 = Date.now();
  const model = await localModel(
    reply ??
      ((body) => {
        const wire = JSON.stringify(body.messages);
        if (wire.includes("Return the remembered word"))
          return { type: "text", text: "recalled " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
        return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
      }),
  );
  const workspace = join(dir, "private");
  const other = join(dir, "other");
  await Promise.all([mkdir(workspace), mkdir(other)]);
  // Teardown closes whatever exists by then: a failure before the activation
  // must not leave the model's listener keeping the runner alive.
  let instance = null;
  t.after(async () => {
    try {
      await instance?.close();
    } finally {
      await model.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const project = (id, name, workspacePath, appId, ownerId, terminal) =>
    createProject({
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
  await store.transact((s) => {
    s.projects.push(
      project("p", "Project", workspace, "cli_fixture", "ou_owner", "dm-terminal"),
      project("q", "Other", other, "cli_other", "ou_other", "other-terminal"),
    );
  });
  let handoff;
  if (handover) handoff = await seedHandover(join(dir, "state.json"), workspace);
  const ledgerFile = join(dir, "managed-claude.sqlite");
  if (suspendedLedger === "unreadable") {
    await writeFile(ledgerFile, "unreadable ledger");
  } else if (suspendedLedger === "fenced" || suspendedLedger === "claimed") {
    const ledger = new ConversationStore(ledgerFile, { claudeRouting: true });
    try {
      if (suspendedLedger === "fenced") {
        ledger.fenceClaudeSource({
          projectId: "p", channelId: "dm:oc_dm", messageId: "om_sealed",
          eventId: "evt_sealed", reason: "sealed_source", fencedAt: 1,
        });
      } else {
        ledger.registerAgent({ projectId: "q", agentId: "claude" });
        ledger.registerChannel({
          projectId: "q", channelId: "dm:oc_q", kind: "private", mainAgentId: "claude",
        });
        ledger.claimClaudeSource({
          projectId: "q", channelId: "dm:oc_q", messageId: "om_claim",
          eventId: "evt_claim", actorId: "ou_other", claimedAt: 1,
        });
      }
    } finally {
      ledger.close();
    }
  }
  const selection = {
    projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", ...(handover ? { handoff } : {}) }],
    profile: profile(executable, model.endpoint),
  };
  if (file)
    await writeFile(join(dir, "claude-routing.json"), JSON.stringify(selection), {
      mode: 0o600,
    });
  const outbound = [],
    privateInputs = [],
    handlers = new Map(),
    observed = new Map(),
    events = [];
  let releaseStartNotice = null;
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
            // The raw payload nests the message body under data: the text
            // lives at request.data.content (outbound records the same shape).
            if (
              failStartNotice &&
              JSON.parse(request.data.content).text === claudeStartNoticeText
            )
              throw new Error("start notice refused");
            if (failNotice && JSON.parse(request.data.content).text.startsWith("【阻塞】"))
              throw new Error("notice refused");
            if (deferStartNotice && JSON.parse(request.data.content).text === claudeStartNoticeText)
              await new Promise((resolve) => {
                releaseStartNotice = resolve;
              });
            outbound.push({ ...request, appId: this.appId, at: Date.now() - t0 });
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
  // The panel handlers as the entry registers them (the snapshot is the
  // panel's visible state).
  const panelHandlers = new Map();
  // Every key the entry asks the trusted secrets reader for: the application
  // secrets at activation, and — only for a live Claude profile's launch, which
  // no fixture profile here ever is — a claude:<project>:<profile> credential.
  const secretAsks = [];
  const host = {
    host: {
      has: () => true,
      call: async (name, input) => {
        if (name !== "secrets.get") return {};
        secretAsks.push(input.key);
        return ["app:p", "app:q"].includes(input.key)
          ? { value: "fixture-local-only" }
          : {};
      },
    },
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: dispose },
    events: { on: dispose },
  };
  const options = {
    stateDirectory: dir,
    ...(suspendedLedger && { claudeSelectionFile: false }),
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
          observed
            .set(config.appId, config.onMessage(event, context))
            .get(config.appId),
      }),
    ...(file
      ? {}
      : {
          claudeRouting: {
            ...selection,
            ...(turnTimeoutMs ? { turnTimeoutMs } : {}),
            // The knob rides the direct options only: the persisted selection
            // file stays exactly the two-key shape the composition reader
            // validates, so file-mode compositions run the production
            // default.
            ...(startNoticeMs ? { startNoticeMs } : {}),
            observe: (record) => events.push({ ...record, at: Date.now() - t0 }),
          },
        }),
  };
  instance = await activatePlugin(host, options);
  await instance.recovery;
  const receive = async (
    messageId,
    text,
    {
      chat = "oc_dm",
      type = "p2p",
      app = "cli_fixture",
      actor = "ou_owner",
      eventId = "evt_" + messageId,
      // Feishu carries message.create_time as epoch milliseconds in a decimal
      // string; a handoff binding serves only a source created at or after
      // the decision.
      createdAt,
    } = {},
  ) => {
    observed.delete(app);
    assert.deepEqual(
      handlers.get(app)["im.message.receive_v1"](
        {
          event_id: eventId,
          app_id: app,
          sender: { sender_type: "user", sender_id: { open_id: actor } },
          message: {
            message_id: messageId,
            chat_id: chat,
            chat_type: type,
            message_type: "text",
            content: JSON.stringify({ text }),
            ...(createdAt === undefined ? {} : { create_time: String(createdAt) }),
          },
        },
        {},
      ),
      {},
    );
    await Promise.resolve();
    return observed.get(app);
  };
  // Status changes must go through the activated plugin's own store: the
  // harness Store above only seeds state.json before activation.
  const setProjectStatus = (id, status) =>
    instance.store.transact((s) => {
      s.projects.find((p) => p.id === id).status = status;
    });
  // Close for good: the harness teardown must not close a second time.
  const close = async () => {
    await instance.close();
    instance = { close: async () => {} };
  };
  const reopen = async (overrides = {}) => {
    await instance.close();
    instance = await activatePlugin(host, { ...options, ...overrides });
    await instance.recovery;
  };
  return {
    dir,
    model,
    store,
    outbound,
    file: join(dir, "managed-claude.sqlite"),
    fileShape: () => fileShape(join(dir, "managed-claude.sqlite")),
    // Everything else in the state directory beside what the harness and the
    // product keep there: a temporary ledger would show up here.
    strangers: async () =>
      (await readdir(dir)).filter(
        (name) => !["state.json", "claude-routing.json", "managed-claude.sqlite", "private", "other", "worker.lock"].includes(name),
      ),
    // The decision in effect, written as the next activation reads it, with
    // the selection file carrying the matching handoff.
    addHandover: async () => {
      const handoff = await seedHandover(join(dir, "state.json"), workspace);
      await writeFile(
        join(dir, "claude-routing.json"),
        JSON.stringify({ ...selection, projects: [{ ...selection.projects[0], handoff }] }),
        { mode: 0o600 },
      );
    },
    // The decision withdrawn from the Core file (no record in effect).
    dropHandoverRecord: async () => {
      const stateFile = join(dir, "state.json");
      const state = JSON.parse(await readFile(stateFile, "utf8"));
      delete state.ownerPilotClaudeHandover;
      await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
    },
    // Core's own ledger record, as the next activation reads it.
    coreRecord: async () =>
      JSON.parse(await readFile(join(dir, "state.json"), "utf8")).claudeLedger ?? null,
    privateInputs,
    events,
    secretAsks,
    // The ingress result is the protocol disposition only; the settled turn
    // is an observation. A selection file carries no observer.
    settled: (messageId) =>
      events.findLast((e) => e.kind === "settled" && e.messageId === messageId),
    receive,
    setProjectStatus,
    close,
    reopen,
    // The panel's visible state.
    snapshot: () => panelHandlers.get("snapshot")(),
    // The pilot state as the next activation reads it from disk.
    pilotState: async () => {
      const reloaded = new Store(join(dir, "state.json"));
      await reloaded.load();
      const s = reloaded.snapshot();
      return { anchor: s.ownerPilotLedger, handover: s.ownerPilotClaudeHandover };
    },
    get instance() {
      return instance;
    },
    // Releases a start-notice send held open by deferStartNotice.
    releaseStartNotice: () => releaseStartNotice?.(),
    outboundText: () => outbound.map(({ data }) => JSON.parse(data.content).text),
    ledger: async () => {
      const db = new DatabaseSync(join(dir, "managed-claude.sqlite"), { readOnly: true });
      // SQLite rows have a null prototype; compare plain objects.
      const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
      try {
        return {
          claims: rows(
            "SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at",
          ),
          sessions: rows(
            "SELECT provider, provider_session AS providerSession, capability_version AS capability, state, channel_kind AS kind FROM owned_sessions",
          ),
          turns: rows(
            "SELECT status, provider_turn AS providerTurn, input_seq AS seq, input_json AS input FROM managed_turns ORDER BY input_seq",
          ),
          receipts: rows(
            `SELECT y.external_message_id AS externalId, y.state, c.agent, o.turn_id AS turn
             FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id
             JOIN conversations c ON c.id=o.conversation ORDER BY o.seq`,
          ),
          launches: rows("SELECT state FROM managed_launches ORDER BY id").map(
            (r) => r.state,
          ),
          processes: rows(
            "SELECT role, exit_receipt AS exitReceipt FROM managed_processes",
          ),
        };
      } finally {
        db.close();
      }
    },
  };
}

test("an unqualified Claude build is reported as not submitted without leaving a model turn", async (t) => {
  const h = await harness(t, { executable: process.execPath });
  const source = "om_unsupported_version";
  const text = "Synthetic input for the version gate.";
  assert.equal((await h.receive(source, text)).status, "received");
  await turnSettled(h, source);
  const settled = h.settled(source);
  assert.equal(settled.state, "blocked");
  assert.equal(settled.code, "unsupported_version");
  assert.equal(settled.outcome, "not_submitted");
  assert.equal(settled.delivery, "none");
  assert.equal(settled.notice, "sent");
  assert.equal((await h.receive(source, text, { eventId: "evt_version_redelivery" })).status, "duplicate");
  assert.deepEqual(h.outboundText(), [
    "【阻塞】当前 Claude Code 版本不受支持（unsupported_version）。这条消息未提交给模型。请联系管理员恢复受支持版本后发送新消息。",
  ]);
  assert.equal(h.model.requests.length, 0);
  const ledger = await h.ledger();
  assert.deepEqual(ledger.claims, [{ project: "p", messageId: source }]);
  assert.deepEqual(ledger.sessions, []);
  assert.deepEqual(ledger.turns, []);
  assert.deepEqual(ledger.processes, []);
  assert.deepEqual(ledger.receipts, []);
  const db = new DatabaseSync(h.file, { readOnly: true });
  try {
    assert.deepEqual({ ...db.prepare("SELECT code, launch, session FROM managed_dispatches").get() }, {
      code: "unsupported_version", launch: null, session: null,
    });
    const launches = db.prepare("SELECT state, stop_receipt AS receipt FROM managed_launches").all();
    assert.equal(launches.length, 1);
    assert.equal(launches[0].state, "stopped");
    assert.ok(launches[0].receipt);
    assert.equal(db.prepare("SELECT count(*) AS n FROM managed_workspace_reservations").get().n, 0);
  } finally {
    db.close();
  }
});

test(
  "the normal private-chat entry completes an owned Claude turn, a second turn on the same session, and exits without leaking old sources",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t);
    const first = await h.receive("om_dm1", "Remember WORD-abc123. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_dm1");
    assert.equal(h.settled("om_dm1").delivery, "sent");
    // The entry hands the route a credentials reader (for a live profile);
    // a fixture profile never asks it for one.
    assert.deepEqual(h.secretAsks.filter((k) => k.startsWith("claude:")), []);
    assert.deepEqual(
      h.outbound.map(({ appId, params, data }) => [
        appId,
        params.receive_id_type,
        data.receive_id,
        JSON.parse(data.content).text,
      ]),
      [["cli_fixture", "chat_id", "oc_dm", "stored WORD-abc123\n\n【IDLE】"]],
    );
    // The sender is bound to the original message and the private chat.
    const after = await h.ledger();
    assert.deepEqual(after.claims, [{ project: "p", messageId: "om_dm1" }]);
    assert.equal(after.sessions.length, 1);
    assert.equal(after.sessions[0].provider, "claude");
    assert.equal(after.sessions[0].capability, "claude-2.1.81-stream-json-v1");
    assert.equal(after.sessions[0].kind, "private");
    assert.deepEqual(
      after.turns.map((r) => [r.status, r.seq]),
      [["completed", 1]],
    );
    assert.deepEqual(
      after.receipts.map((r) => [r.externalId, r.state, r.agent]),
      [["om_out1", "sent", "claude"]],
    );
    // Only the new question is applied on the wire.
    const frames = h.events.filter((e) => e.kind === "frame");
    assert.equal(frames.length, 1);
    const wire = (text) =>
      Buffer.byteLength(
        JSON.stringify({
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000000",
          session_id: "00000000-0000-4000-8000-000000000000",
          parent_tool_use_id: null,
          message: { role: "user", content: text },
        }),
      ) + 1;
    assert.equal(frames[0].bytes, wire("Remember WORD-abc123. Reply OK."));
    assert.equal(h.events.filter((e) => e.kind === "open").length, 1);
    assert.equal(h.model.requests.length, 1);
    // The CLI prepends its own billing header and agent preamble; the final
    // system block is the contract plus the status-tag rule and the managed
    // turn note, exactly.
    const system = h.model.requests[0].system;
    assert.equal(
      system.at(-1).text,
      contract + "\n\n" + STATUS_TAG_RULE + "\n" + MANAGED_STATUS_TAG_NOTE,
    );
    assert.equal(system.length, 3);
    assert.equal(h.privateInputs.length, 0);

    // Second turn: same owned session, only the new question applied.
    const second = await h.receive("om_dm2", "Return the remembered word.");
    assert.equal(second.status, "received");
    await turnSettled(h, "om_dm2");
    assert.equal(h.settled("om_dm2").delivery, "sent");
    assert.deepEqual(h.outboundText(), [
      "stored WORD-abc123\n\n【IDLE】",
      "recalled WORD-abc123\n\n【IDLE】",
    ]);
    const next = await h.ledger();
    assert.equal(next.sessions.length, 1);
    assert.equal(next.sessions[0].providerSession, after.sessions[0].providerSession);
    assert.deepEqual(
      next.turns.map((r) => [r.status, r.seq]),
      [["completed", 1], ["completed", 2]],
    );
    assert.notEqual(next.turns[0].providerTurn, next.turns[1].providerTurn);
    assert.deepEqual(
      next.receipts.map((r) => [r.externalId, r.state]),
      [["om_out1", "sent"], ["om_out2", "sent"]],
    );
    // The launch stays open between turns; it is only stopped at close.
    assert.deepEqual(next.launches, ["active"]);
    const frames2 = h.events.filter((e) => e.kind === "frame");
    assert.equal(frames2.length, 2);
    assert.equal(frames2[1].bytes, wire("Return the remembered word."));
    assert.equal(h.events.filter((e) => e.kind === "open").length, 1);
    assert.equal(h.model.requests.length, 2);
    assert.equal(h.model.requests[1].messages.length, 3);
    // The CLI marks the trailing user block with cache_control; the text is
    // exactly the new question.
    const last = h.model.requests[1].messages.at(-1).content;
    assert.equal(
      Array.isArray(last) ? last.map((b) => b.text).join("") : last,
      "Return the remembered word.",
    );

    // A redelivered source is a duplicate and never reaches the ordinary path.
    assert.equal(
      (await h.receive("om_dm1", "Remember WORD-abc123. Reply OK.", { eventId: "evt_again" }))
        .status,
      "duplicate",
    );
    assert.equal(h.outbound.length, 2);
    assert.equal(h.privateInputs.length, 0);

    // A project outside the selection keeps the ordinary path untouched.
    await h.receive("om_other", "ordinary private request", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_other",
    });
    // The ordinary path receives the full owner prompt; the new source text is
    // embedded verbatim, and nothing is sent back through the managed outbox.
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    assert.match(h.privateInputs[0].text, /"text":"ordinary private request"/);

    // Exit: the audience is removed while the route is active. New managed
    // inbound stops, in-flight work drains or seals, old sources keep their
    // attribution and only later new sources may take the ordinary path.
    await h.setProjectStatus("p", "paused");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(h.instance.store.snapshot().projects.find((p) => p.id === "p").status, "paused");
    assert.equal(
      (await h.receive("om_dm1", "Remember WORD-abc123. Reply OK.", { eventId: "evt_redelivered" }))
        .status,
      "ignored",
    );
    assert.equal(h.outbound.length, 2);
    assert.equal(h.privateInputs.length, 1);
    assert.equal(
      (await h.receive("om_dm3", "new source while the project is paused")).status,
      "ignored",
    );
    assert.equal(h.privateInputs.length, 1);

    await h.setProjectStatus("p", "active");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      (await h.receive("om_dm2", "Return the remembered word.", { eventId: "evt_old" })).status,
      "ignored",
    );
    const later = await h.receive("om_dm4", "later new source takes the ordinary path");
    assert.equal(later.status, "received");
    assert.equal(h.privateInputs.length, 2);
    assert.equal(h.privateInputs[1].terminal, "dm-terminal");
    assert.match(h.privateInputs[1].text, /"text":"later new source takes the ordinary path"/);
    assert.equal(h.outbound.length, 2);
    await h.close();
    const exited = await h.ledger();
    assert.deepEqual(
      exited.claims.map((r) => r.messageId),
      ["om_dm1", "om_dm2"],
    );
    assert.deepEqual(exited.launches, ["stopped"]);
    assert.deepEqual(
      exited.processes.map((r) => [r.role, typeof r.exitReceipt]),
      [["app-server", "string"]],
    );
    assert.equal(
      h.events.find((e) => e.kind === "turn" && e.status === "completed").code,
      undefined,
    );
    // Observe records never carry prompt or reply bodies.
    assert.equal(/WORD-abc123|Remember|Reply OK/.test(JSON.stringify(h.events)), false);
    await readFile(join(h.dir, "state.json"));
    assert.equal((await stat(join(h.dir, "state.json"))).mode & 0o777, 0o600);
  },
);

test(
  "an in-flight turn is sealed without a reply when the audience is removed",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t);
    const pending = h.receive("om_dm5", "Remember WORD-inflight. Reply OK.");
    // The audience is removed only once the frame is on the wire, i.e. the
    // turn is genuinely in flight at the provider.
    const deadline = Date.now() + 30000;
    while (!h.events.some((e) => e.kind === "frame")) {
      assert.ok(Date.now() < deadline, "frame was never written");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await h.setProjectStatus("p", "paused");
    const result = await pending;
    assert.ok(["ignored", "received"].includes(result.status), JSON.stringify(result));
    if (result.status === "received") {
      await turnSettled(h, "om_dm5");
      const settled = h.settled("om_dm5");
      assert.equal(settled.delivery, "none");
      assert.notEqual(settled.state, "completed");
    }
    assert.equal(h.outbound.length, 0);
    assert.equal(h.privateInputs.length, 0);
    assert.equal(
      (await h.receive("om_dm5", "Remember WORD-inflight. Reply OK.", { eventId: "evt_redelivered" }))
        .status,
      "ignored",
    );
    assert.equal(h.outbound.length, 0);
    await h.close();
    const sealed = await h.ledger();
    assert.deepEqual(sealed.claims.map((r) => r.messageId), ["om_dm5"]);
    assert.ok(sealed.turns.every((r) => r.status !== "completed"), JSON.stringify(sealed.turns));
    assert.equal(sealed.receipts.length, 0);
    assert.deepEqual(sealed.launches, ["stopped"]);
  },
);

test(
  "the state-directory selection file composes the route and residual claims survive a restart without it",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true });
    const first = await h.receive("om_dm6", "Remember WORD-file. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-file");
    assert.deepEqual(h.outboundText(), ["stored WORD-file\n\n【IDLE】"]);
    assert.equal((await stat(join(h.dir, "claude-routing.json"))).mode & 0o777, 0o600);

    // Removing the selection is an activation-time change: after the reload
    // only residual claims remain, old sources stay denied and new sources
    // take the ordinary path.
    await rm(join(h.dir, "claude-routing.json"));
    await h.reopen();
    assert.equal(
      (await h.receive("om_dm6", "Remember WORD-file. Reply OK.", { eventId: "evt_redelivered" }))
        .status,
      "ignored",
    );
    await h.receive("om_dm7", "ordinary after exit");
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.privateInputs[0].terminal, "dm-terminal");
    assert.match(h.privateInputs[0].text, /"text":"ordinary after exit"/);
    assert.equal(h.outbound.length, 1);
    const ledger = await h.ledger();
    assert.deepEqual(ledger.claims.map((r) => r.messageId), ["om_dm6"]);
    assert.deepEqual(ledger.launches, ["stopped"]);
  },
);

test(
  "the rollback entry's explicit switch disables a selection file that is still there: nothing is composed from it, old claims stay denied and new sources take the ordinary path",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true });
    assert.equal((await h.receive("om_dm8", "Remember WORD-disabled. Reply OK.")).status, "received");
    await replyStored(h, "stored WORD-disabled");
    assert.deepEqual(h.outboundText(), ["stored WORD-disabled\n\n【IDLE】"]);
    // The selection file stays exactly where the product left it; only the
    // audited switch keeps this entry from composing a route from it.
    await h.reopen({ claudeSelectionFile: false });
    assert.ok((await stat(join(h.dir, "claude-routing.json"))).isFile());
    assert.equal(
      (await h.receive("om_dm8", "Remember WORD-disabled. Reply OK.", { eventId: "evt_redelivered" }))
        .status,
      "ignored",
    );
    await h.receive("om_dm9", "ordinary under rollback");
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.privateInputs[0].terminal, "dm-terminal");
    assert.match(h.privateInputs[0].text, /"text":"ordinary under rollback"/);
    assert.equal(h.outbound.length, 1);
    const ledger = await h.ledger();
    assert.deepEqual(ledger.claims.map((r) => r.messageId), ["om_dm8"]);
    assert.deepEqual(ledger.launches, ["stopped"]);
  },
);

// E3b (a release gate): the rollback entry's shape with the handover in
// effect — the selection file is still in place but composed by nothing, the
// ledger keeps the claims made before the rollback, and the record says the
// anchor chat belongs to the Claude route. The anchor chat's new sources must
// not be served silently by the ordinary path: the record alone fences the
// target and tells the owner once (as a refused proposal does); another
// private chat stays ordinary, the old claim stays denied, pilot commands stay
// refused, nothing reaches a model, the record is untouched, and the panel
// shows the state. (Before the fix nothing read the record: the anchor chat was
// ordinary again, silently.)
test(
  "E3b, the rollback shape with the handover in effect: the anchor chat's new sources are fenced by the record with one owner notice — never the ordinary path, no model — the old claim stays denied, another private chat stays ordinary, pilot commands stay refused, the record is untouched and the panel shows the suspended fenced state",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true, handover: true });
    // Before the rollback shape: the selection composes the route for the
    // decision in effect, and a timely anchor source turns on it.
    assert.equal(
      (await h.receive("om_rb1", "Remember WORD-rollback. Reply OK.", { createdAt: Date.now() })).status,
      "received",
    );
    await replyStored(h, "stored WORD-rollback");
    assert.deepEqual(h.outboundText(), ["stored WORD-rollback\n\n【IDLE】"]);
    // (A composed ordinary route has no panel key of its own — unchanged.)
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    await h.reopen({ claudeSelectionFile: false });
    assert.ok((await stat(join(h.dir, "claude-routing.json"))).isFile());
    // The claim made before the rollback stays denied; it is never a turn and
    // never the ordinary path. It is this instance's first fenced source, so it
    // carries the owner's one notice (the counts: that notice, no ordinary
    // path, no model beyond the served turn); a new source after it adds none.
    assert.equal(
      (await h.receive("om_rb1", "Remember WORD-rollback. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" })).status,
      "ignored",
    );
    assert.deepEqual(
      [h.outbound.length, h.privateInputs.length, h.model.requests.length],
      [2, 0, 1],
    );
    // A new anchor-chat source: fenced by the record, never the ordinary path,
    // no second notice — the owner's notice (sent at the old claim above) is
    // the suspended route's, to the owner's chat alone.
    assert.equal((await h.receive("om_rb2", "ordinary under rollback", { createdAt: Date.now() })).status, "ignored");
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.outbound.length, 2);
    assert.equal(JSON.parse(h.outbound[1].data.content).text, "Claude 私聊路由已暂停（claude_handover_without_route）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。");
    assert.equal(h.outbound[1].data.receive_id, "oc_dm");
    assert.equal(h.outbound[1].params.receive_id_type, "chat_id");
    // Again, and timeless: fenced, no second notice.
    assert.equal((await h.receive("om_rb3", "ordinary under rollback, again", { createdAt: Date.now() })).status, "ignored");
    assert.equal((await h.receive("om_rb4", "ordinary under rollback, timeless")).status, "ignored");
    assert.equal(h.outbound.length, 2);
    assert.equal(h.privateInputs.length, 0);
    // Another private chat of the anchor project keeps the ordinary path: the
    // suspension fences the anchor's own chat alone (the handover's audience,
    // read from the trusted anchor), never the whole project (M3, narrowed).
    // The source reaches the project's terminal exactly as before the
    // rollback, with no second notice, no model turn and no ledger claim.
    assert.equal(
      (await h.receive("om_rb5", "other chat under rollback", { chat: "oc_other", createdAt: Date.now() })).status,
      "received",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["dm-terminal"],
    );
    assert.match(h.privateInputs[0].text, /"text":"other chat under rollback"/);
    assert.equal(h.outbound.length, 2);
    assert.equal(h.model.requests.length, 1);
    // Pilot commands stay refused on the anchor project.
    assert.equal((await h.receive("om_rb6", "/cingcing-pilot 恢复这次零提交试验", { createdAt: Date.now() })).status, "ignored");
    assert.equal(h.privateInputs.length, 1);
    // Another project keeps the ordinary path untouched.
    await h.receive("om_rb7", "other project under rollback", { app: "cli_other", actor: "ou_other", chat: "oc_q" });
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["dm-terminal", "other-terminal"],
    );
    assert.match(h.privateInputs[1].text, /"text":"other project under rollback"/);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 2);
    const ledger = await h.ledger();
    assert.deepEqual(ledger.claims.map((r) => r.messageId), ["om_rb1"]);
    assert.deepEqual(ledger.launches, ["stopped"]);
    // The record is untouched: one handover, in effect.
    const state = await h.pilotState();
    assert.equal(state.handover.handovers.length, 1);
    assert.equal(state.handover.handovers[0].withdrawnAt, undefined);
    // The panel shows the state.
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_without_route", fenced: true,
    });
  },
);

test(
  "a second source is dispatched only after the first turn's terminal state and send receipt",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    // The first reply is held at the model so the second source arrives while
    // the first turn is still in flight.
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, {
      reply: async (body) => {
        // Only the newest user turn carries the current word.
        const last = body.messages.at(-1);
        const text = typeof last.content === "string" ? last.content : last.content.map((b) => b.text).join("");
        const word = /WORD-[0-9a-z]+/i.exec(text)?.[0];
        if (word === "WORD-gate1") await gate;
        return { type: "text", text: "stored " + word };
      },
    });
    const first = h.receive("om_g1", "Remember WORD-gate1. Reply OK.");
    const second = h.receive("om_g2", "Remember WORD-gate2. Reply OK.");
    // Both sources are claimed immediately and in order; the first turn reaches
    // the model and is held there, and nothing else moves.
    const deadline = Date.now() + 30000;
    while (h.model.requests.length < 1) {
      assert.ok(Date.now() < deadline, "first turn never reached the model");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.events.filter((e) => e.kind === "frame").length, 1);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 0);
    // Release the first turn: its receipt precedes the second frame.
    release();
    await Promise.all([first, second]);
    await eventually(
      () =>
        h.settled("om_g1") !== undefined &&
        h.settled("om_g2") !== undefined &&
        h.outbound.length === 2,
      { timeout: 60000 },
    );
    assert.equal(h.settled("om_g1").delivery, "sent");
    assert.equal(h.settled("om_g2").delivery, "sent");
    assert.deepEqual(h.outbound.map((o) => JSON.parse(o.data.content).text), [
      "stored WORD-gate1\n\n【IDLE】",
      "stored WORD-gate2\n\n【IDLE】",
    ]);
    const frames = h.events.filter((e) => e.kind === "frame");
    assert.equal(frames.length, 2);
    assert.equal(frames[1].at >= h.outbound[0].at, true);
    assert.equal(h.events.filter((e) => e.kind === "open").length, 1);
    assert.equal(h.model.requests.length, 2);
    const ledger = await h.ledger();
    assert.deepEqual(
      ledger.claims.map((r) => r.messageId),
      ["om_g1", "om_g2"],
    );
    assert.deepEqual(
      ledger.turns.map((r) => [r.status, r.seq]),
      [["completed", 1], ["completed", 2]],
    );
  },
);

test(
  "an unknown first-turn result never dispatches a second turn on that session",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    // The model never answers the first turn; the adapter retires the session
    // at its turn timeout and the outcome is unknown.
    const h = await harness(t, {
      turnTimeoutMs: 1500,
      reply: (body) =>
        /WORD-hang1/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-hang2" },
    });
    const first = await h.receive("om_h1", "Remember WORD-hang1. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_h1");
    assert.equal(h.settled("om_h1").delivery, "none");
    assert.notEqual(h.settled("om_h1").state, "completed");
    // Silence is gone: the unknown outcome owes the owner exactly one fixed
    // notice (the generic sentence for its settled state/code), while the
    // ledger keeps no model outbox row — the notice is not a model reply.
    assert.equal(h.settled("om_h1").notice, "sent");
    assert.equal(h.outbound.length, 1);
    // The model never answered, so the settled code is the provider
    // unavailable outcome; the result-unknown sentence names exactly it.
    assert.equal(
      h.outboundText()[0],
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
    );
    // The second source is still claimed and attributed, but the session is
    // no longer trusted: no frame, no reply, never the ordinary path — and
    // its refusal owes the owner the session_conflict notice alone.
    const second = await h.receive("om_h2", "Remember WORD-hang2. Reply OK.");
    assert.equal(second.status, "received");
    await turnSettled(h, "om_h2");
    assert.equal(h.settled("om_h2").delivery, "none");
    assert.equal(h.settled("om_h2").notice, "sent");
    assert.equal(h.events.filter((e) => e.kind === "frame").length, 1);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 2);
    assert.equal(
      h.outboundText()[1],
      "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。",
    );
    assert.equal(h.privateInputs.length, 0);
    await h.close();
    const ledger = await h.ledger();
    assert.deepEqual(
      ledger.claims.map((r) => r.messageId),
      ["om_h1", "om_h2"],
    );
    assert.deepEqual(ledger.receipts, []);
    assert.ok(ledger.turns.every((r) => r.status !== "completed"), JSON.stringify(ledger.turns));
    assert.deepEqual(ledger.launches, ["stopped"]);
  },
);

test(
  "measurement: the same message and history cost less on the wire than the ordinary path, and the second turn applies only the new question",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t);
    const question1 = "Remember WORD-measure. Reply OK.";
    const question2 = "Return the remembered word.";
    assert.equal((await h.receive("om_m1", question1)).status, "received");
    assert.equal((await h.receive("om_m2", question2)).status, "received");
    await turnSettled(h, "om_m1");
    await turnSettled(h, "om_m2");
    assert.equal(h.settled("om_m1").delivery, "sent");
    assert.equal(h.settled("om_m2").delivery, "sent");
    // The ordinary path for the same project state receives the full owner
    // prompt for each source (see the exit regression); measure it once.
    await h.setProjectStatus("p", "paused");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await h.setProjectStatus("p", "active");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await h.receive("om_m3", question2);
    assert.equal(h.privateInputs.length, 1);
    const ordinaryBytes = Buffer.byteLength(h.privateInputs[0].text);
    const frames = h.events.filter((e) => e.kind === "frame");
    const turns = h.events.filter((e) => e.kind === "turn");
    const results = h.events.filter((e) => e.kind === "event" && e.type === "result");
    const requestBytes = h.model.requests.map((r) => Buffer.byteLength(JSON.stringify(r)));
    const usage = results.map((r) => ({
      input: r.usage?.input_tokens,
      output: r.usage?.output_tokens,
      cacheRead: r.usage?.cache_read_input_tokens,
      cacheCreate: r.usage?.cache_creation_input_tokens,
    }));
    t.diagnostic(
      JSON.stringify({
        ordinary: { appliedBytes: ordinaryBytes },
        managed: {
          frameBytes: frames.map((f) => f.bytes),
          turnElapsedMs: turns.map((e) => e.elapsedMs),
          modelRequestBytes: requestBytes,
          modelMessages: h.model.requests.map((r) => r.messages.length),
          modelSystemBlocks: h.model.requests.map((r) => r.system.length),
          usage,
        },
      }),
    );
    // Applied input: each frame is exactly one question plus the frame envelope.
    const envelope = (text) =>
      Buffer.byteLength(
        JSON.stringify({
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000000",
          session_id: "00000000-0000-4000-8000-000000000000",
          parent_tool_use_id: null,
          message: { role: "user", content: text },
        }),
      ) + 1;
    assert.equal(frames[0].bytes, envelope(question1));
    assert.equal(frames[1].bytes, envelope(question2));
    assert.ok(frames[1].bytes < ordinaryBytes / 10);
    // Upstream request: the second request carries the conversation the CLI
    // keeps itself; the applied input did not grow with history.
    assert.ok(requestBytes[1] > requestBytes[0]);
    assert.ok(frames[1].bytes <= frames[0].bytes + 64);
    // Real usage is reported per turn by the provider result.
    assert.equal(usage.length, 2);
    assert.ok(usage.every((u) => Number.isSafeInteger(u.input) && Number.isSafeInteger(u.output)));
    await h.close();
  },
);

// The entry's own diagnostics (console.error) while a test runs: the line
// each call leads with.
const captureDiagnostics = (t) => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(String(args[0]));
  t.after(() => {
    console.error = original;
  });
  return lines;
};

// Gate D (a release gate): Core holds a fixed ledger identity and the path
// holds another file — a byte-identical copy is another file too. The ordinary
// entry (the selection gone, no decision in effect) opens nothing: the file
// stays byte-for-byte as it was, no temporary ledger appears, and one
// diagnostic names Core's own code and the project its record names. Nothing
// is read, so nothing tells a source the route claimed from one it never saw:
// the old source of the record-named project is kept off the ordinary path on
// the record alone (ignored, no terminal input, no model request, nothing
// replayed), while the other project serves and Core keeps writing as before.
test(
  "D1, a registered path holding a copy of the fixed ledger: the ordinary entry opens nothing — the file byte-for-byte as it was, no temporary ledger, one diagnostic naming Core's code and the record-named project — the old source of that project never takes the ordinary path (ignored, nothing replayed), and the other project serves while Core keeps writing",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true, handover: true });
    assert.equal(
      (await h.receive("om_d1", "Remember WORD-d1. Reply OK.", { createdAt: Date.now() })).status,
      "received",
    );
    await replyStored(h, "stored WORD-d1");
    assert.deepEqual(h.outboundText(), ["stored WORD-d1\n\n【IDLE】"]);
    await h.close();
    const record = await h.coreRecord();
    // Core's fixed record: the generation and the file it fixed, no intent.
    assert.match(record.generation, /^[0-9a-f]{64}$/);
    assert.match(record.fileId, /^[0-9a-f]{64}$/);
    assert.equal(record.intent, undefined);
    // The record names the project the ledger was fixed for.
    assert.deepEqual(
      record.history.map((entry) => entry.handover),
      ["p"],
    );
    const fixed = await h.fileShape();
    // The copy: the same bytes as another file.
    await rename(h.file, join(h.dir, "fixed.sqlite.kept"));
    await copyFile(join(h.dir, "fixed.sqlite.kept"), h.file);
    const copy = await h.fileShape();
    assert.equal(copy.sha, fixed.sha);
    assert.notEqual(copy.ino, fixed.ino);
    await rm(join(h.dir, "claude-routing.json"));
    await h.dropHandoverRecord();
    const lines = captureDiagnostics(t);
    await h.reopen();
    assert.deepEqual(await h.fileShape(), copy);
    assert.deepEqual(await h.strangers(), ["fixed.sqlite.kept"]);
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊账本未被打开（claude_handover_ledger_replaced）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（p）的私聊暂不走普通路径，其他项目照常。",
      ],
    );
    // The old source (a redelivery under another event id, and a fresh one)
    // of the record-named project: kept off the ordinary path — nothing is
    // read that could tell it from a claimed source, so it is not served as
    // if it never was. Ignored, no terminal input, no model request, no
    // reply, and nothing written to the file.
    assert.equal(
      (await h.receive("om_d1", "Remember WORD-d1. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" }))
        .status,
      "ignored",
    );
    assert.equal(
      (await h.receive("om_d3", "a fresh source of the same project", { createdAt: Date.now() })).status,
      "ignored",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(h.privateInputs, []);
    // Only the request of the first turn, before the replacement.
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 1);
    assert.deepEqual(await h.fileShape(), copy);
    // Another project serves, and Core keeps writing.
    await h.receive("om_d2", "other project under a replaced ledger", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    const state = JSON.parse(await readFile(join(h.dir, "state.json"), "utf8"));
    assert.equal(state.projects.find((p) => p.id === "q").status, "paused");
    assert.deepEqual(state.claudeLedger, record);
    assert.deepEqual(await h.fileShape(), copy);
    assert.deepEqual(await h.strangers(), ["fixed.sqlite.kept"]);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 1);
  },
);

// Gate D, the site that ran the route before Core kept identities (an MX6
// site): a ledger Core never verified is at the path when the decision comes
// into effect. The composition refuses with claude_handover_ledger_untrusted
// and records the path blocked — the file byte-for-byte as it was, nothing
// created, the route suspended for the named project alone with one diagnostic,
// the anchor chat fenced by the record, the other project serving and Core
// writing. The ordinary entry does not open the blocked path either. The
// block never lifts by itself: with the file moved away, the next composition
// refuses with claude_handover_ledger_blocked and nothing is created there.
test(
  "D2, a ledger Core never verified at the path when the decision comes into effect: the composition refuses with claude_handover_ledger_untrusted and records the path blocked (the file untouched, nothing created, the project suspended alone, the other project serving and Core writing), the ordinary entry opens nothing of it, and once the file is moved away the composition refuses with claude_handover_ledger_blocked, nothing created in its place",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    // The site ran the route without a decision: a ledger with a claim, and
    // no identity in Core.
    const h = await harness(t, { file: true });
    assert.equal((await h.receive("om_m1", "Remember WORD-mx6. Reply OK.")).status, "received");
    await replyStored(h, "stored WORD-mx6");
    assert.equal(await h.coreRecord(), null);
    await h.close();
    const legacy = await h.fileShape();
    // The decision comes into effect: the proposal carries the handoff.
    await h.addHandover();
    const lines = captureDiagnostics(t);
    await h.reopen();
    const record = await h.coreRecord();
    // Core's blocked record: the observations alone, no file fixed, no intent.
    assert.equal(record.fileId, undefined);
    assert.equal(record.intent, undefined);
    const observation = record.history.at(-1);
    assert.equal(observation.kind, "blocked");
    assert.match(observation.fileId, /^[0-9a-f]{64}$/);
    assert.deepEqual(await h.fileShape(), legacy);
    assert.deepEqual(await h.strangers(), []);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_ledger_untrusted", fenced: true,
    });
    // The anchor chat is fenced by the record — never the ordinary path, no
    // model — with the owner's one notice.
    assert.equal((await h.receive("om_m2", "under an unverified ledger", { createdAt: Date.now() })).status, "ignored");
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 2);
    assert.equal(
      JSON.parse(h.outbound[1].data.content).text,
      "Claude 私聊路由已暂停（claude_handover_ledger_untrusted）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。",
    );
    // Another project serves, and Core keeps writing.
    await h.receive("om_m3", "other project under an unverified ledger", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    assert.equal(
      JSON.parse(await readFile(join(h.dir, "state.json"), "utf8")).projects.find((p) => p.id === "q").status,
      "paused",
    );
    assert.deepEqual(await h.fileShape(), legacy);
    // The ordinary entry (the selection gone, no decision in effect) opens
    // nothing of the blocked path. The Core file is edited only while no
    // instance holds it.
    await h.close();
    await rm(join(h.dir, "claude-routing.json"));
    await h.dropHandoverRecord();
    await h.reopen();
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.deepEqual(await h.fileShape(), legacy);
    assert.deepEqual(await h.strangers(), []);
    // The project the blocked record names: its private sources are kept off
    // the ordinary path on the record alone (nothing is read of the file),
    // and nothing is written to the file.
    assert.equal(
      (await h.receive("om_m5", "under a blocked path, ordinary entry", { createdAt: Date.now() })).status,
      "ignored",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual(await h.fileShape(), legacy);
    // The file moved away, the decision in effect again: blocked, and nothing
    // is created in its place.
    await h.close();
    await h.addHandover();
    await rename(h.file, join(h.dir, "legacy.sqlite.moved"));
    await h.reopen();
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["legacy.sqlite.moved"]);
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_ledger_blocked", fenced: true,
    });
    assert.deepEqual((await h.coreRecord()).history.map((e) => e.kind), ["blocked"]);
    assert.equal((await h.receive("om_m4", "under a blocked path", { createdAt: Date.now() })).status, "ignored");
    assert.equal(h.privateInputs.length, 1);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 3);
    assert.equal(
      JSON.parse(h.outbound[2].data.content).text,
      "Claude 私聊路由已暂停（claude_handover_ledger_blocked）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。",
    );
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊路由未装配（claude_handover_ledger_untrusted），仅隔离提案中归属可验证的项目 p；账本身份以 Core 记录为准，路径上的文件未被修改；其他项目不受影响。",
        "[Cingcing] Claude 私聊账本未被打开（claude_handover_ledger_blocked）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（p）的私聊暂不走普通路径，其他项目照常。",
        "[Cingcing] Claude 私聊路由未装配（claude_handover_ledger_blocked），仅隔离提案中归属可验证的项目 p；账本身份以 Core 记录为准，路径上的文件未被修改；其他项目不受影响。",
      ],
    );
  },
);

// The fixed ledger emptied in place (a truncation to zero bytes: the same
// file, so the identity Core fixed and nothing else). The ordinary entry (the
// selection gone, no decision in effect) checks the file read only before any
// reader — let alone the read-write constructor, which would initialize the
// empty file as a fresh ledger and let every answered source run again.
// Nothing opens: the file stays empty, no temporary ledger, one diagnostic
// naming the damaged refusal and the record-named project; every private
// source of that project is kept off the ordinary path on the record alone,
// the other project serves and Core keeps writing. The original content back
// in the same file: the entry reads its claims again — the answered source's
// redelivery stays denied, a fresh source is served.
test(
  "D3, the fixed ledger emptied in place before the ordinary entry: nothing opens (the file stays empty — never initialized as a fresh ledger — no temporary ledger, one diagnostic naming claude_handover_ledger_damaged and the record-named project), the answered source never runs again (ignored, no model request, nothing replayed), the other project serves while Core keeps writing; the original content back in the same file, the redelivery stays denied and a fresh source is served",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true, handover: true });
    assert.equal(
      (await h.receive("om_d1x", "Remember WORD-d3. Reply OK.", { createdAt: Date.now() })).status,
      "received",
    );
    await replyStored(h, "stored WORD-d3");
    assert.deepEqual(h.outboundText(), ["stored WORD-d3\n\n【IDLE】"]);
    await h.close();
    const record = await h.coreRecord();
    assert.match(record.fileId, /^[0-9a-f]{64}$/);
    assert.equal(record.intent, undefined);
    const fixed = await h.fileShape();
    const original = await readFile(h.file);
    // Emptied in place: the same file (same inode), zero bytes.
    await writeFile(h.file, "");
    const emptied = await h.fileShape();
    assert.equal(emptied.ino, fixed.ino);
    assert.equal(emptied.size, 0);
    assert.equal(emptied.sha, createHash("sha256").update("").digest("hex"));
    await rm(join(h.dir, "claude-routing.json"));
    await h.dropHandoverRecord();
    const lines = captureDiagnostics(t);
    await h.reopen();
    // Never initialized: still the same empty file, no temporary ledger, and
    // Core's record is not reshaped by the refusal.
    assert.deepEqual(await h.fileShape(), emptied);
    assert.deepEqual(await h.strangers(), []);
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.deepEqual(await h.coreRecord(), record);
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊账本未被打开（claude_handover_ledger_damaged）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（p）的私聊暂不走普通路径，其他项目照常。",
      ],
    );
    // The answered source again (a redelivery under another event id, and a
    // fresh one of the same project): kept off the ordinary path — nothing is
    // read that could tell a claimed source from a fresh one, so nothing runs
    // again. Ignored, no terminal input, no model request, no reply.
    assert.equal(
      (await h.receive("om_d1x", "Remember WORD-d3. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" }))
        .status,
      "ignored",
    );
    assert.equal(
      (await h.receive("om_d3x", "a fresh source of the same project", { createdAt: Date.now() })).status,
      "ignored",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(h.privateInputs, []);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 1);
    assert.deepEqual(await h.fileShape(), emptied);
    // Another project serves, and Core keeps writing.
    await h.receive("om_d2x", "other project under an emptied ledger", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    const state = JSON.parse(await readFile(join(h.dir, "state.json"), "utf8"));
    assert.equal(state.projects.find((p) => p.id === "q").status, "paused");
    assert.deepEqual(state.claudeLedger, record);
    assert.deepEqual(await h.fileShape(), emptied);
    assert.deepEqual(await h.strangers(), []);
    // The original content back in the same file: the entry reads its claims
    // again — the answered source's redelivery stays denied, and a fresh
    // source of the project is served as before.
    await h.close();
    await writeFile(h.file, original);
    assert.equal((await h.fileShape()).ino, fixed.ino);
    await h.reopen();
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.equal(
      (await h.receive("om_d1x", "Remember WORD-d3. Reply OK.", { createdAt: Date.now(), eventId: "evt_third" }))
        .status,
      "ignored",
    );
    assert.equal(
      (await h.receive("om_d4x", "Remember WORD-d4. Reply OK.", { createdAt: Date.now() + 1000 })).status,
      "received",
    );
    // The ordinary path serves the fresh source of the project, as before the
    // route: the project's terminal takes it (the other project's input from
    // above is the first), no model route, nothing of the answered source.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal", "dm-terminal"],
    );
    assert.ok(h.privateInputs[1].text.includes("Remember WORD-d4. Reply OK."));
    assert.ok(!h.privateInputs.some((i) => i.text.includes("WORD-d3")));
    assert.equal(h.outbound.length, 1);
    assert.equal(h.model.requests.length, 1);
  },
);

// The same emptied file with the decision in effect: the composition refuses
// with claude_handover_ledger_damaged — the route suspended for the named
// project alone, the owner told once, the file never initialized, Core's
// record unchanged — and the original content back in the same file lets the
// next activation compose; the answered source's redelivery is a duplicate.
test(
  "D4, the fixed ledger emptied in place with the decision in effect: the composition refuses with claude_handover_ledger_damaged (the file stays empty, Core's record unchanged, the project suspended alone with one notice, the answered source fenced, the other project serving); the original content back in the same file, the next activation composes and the answered source's redelivery is a duplicate",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true, handover: true });
    assert.equal(
      (await h.receive("om_d1y", "Remember WORD-d4y. Reply OK.", { createdAt: Date.now() })).status,
      "received",
    );
    await replyStored(h, "stored WORD-d4y");
    await h.close();
    const record = await h.coreRecord();
    assert.match(record.fileId, /^[0-9a-f]{64}$/);
    const original = await readFile(h.file);
    await writeFile(h.file, "");
    const emptied = await h.fileShape();
    assert.equal(emptied.size, 0);
    const lines = captureDiagnostics(t);
    await h.reopen();
    assert.deepEqual((await h.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_ledger_damaged", fenced: true,
    });
    assert.deepEqual(await h.fileShape(), emptied);
    assert.deepEqual(await h.strangers(), []);
    assert.deepEqual(await h.coreRecord(), record);
    // The answered source comes again: fenced, never the ordinary path, no
    // model — with the owner's one notice.
    assert.equal(
      (await h.receive("om_d1y", "Remember WORD-d4y. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" }))
        .status,
      "ignored",
    );
    assert.equal(h.privateInputs.length, 0);
    assert.equal(h.model.requests.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(h.outbound.length, 2);
    assert.equal(
      JSON.parse(h.outbound[1].data.content).text,
      "Claude 私聊路由已暂停（claude_handover_ledger_damaged）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。",
    );
    // Another project serves, and Core keeps writing.
    await h.receive("om_d2y", "other project under an emptied ledger", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    assert.deepEqual(await h.fileShape(), emptied);
    assert.deepEqual(await h.coreRecord(), record);
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊路由未装配（claude_handover_ledger_damaged），仅隔离提案中归属可验证的项目 p；账本身份以 Core 记录为准，路径上的文件未被修改；其他项目不受影响。",
      ],
    );
    // The original content back in the same file: the next activation composes
    // the route for the record in effect; the answered source's redelivery is
    // a duplicate (nothing runs again), and a fresh source is served.
    await h.close();
    await writeFile(h.file, original);
    await h.reopen();
    // The ordinary entry shows a composed route by what it does, not on the
    // panel: the answered source's redelivery is a duplicate (nothing runs
    // again), and a fresh source is served.
    assert.equal(
      (await h.receive("om_d1y", "Remember WORD-d4y. Reply OK.", { createdAt: Date.now(), eventId: "evt_third" }))
        .status,
      "duplicate",
    );
    assert.equal(
      (await h.receive("om_d3y", "Remember WORD-d4z. Reply OK.", { createdAt: Date.now() + 1000 })).status,
      "received",
    );
    for (let i = 0; i < 100 && h.outbound.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(h.outboundText(), ["stored WORD-d4y\n\n【IDLE】", "Claude 私聊路由已暂停（claude_handover_ledger_damaged）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。", "stored WORD-d4z\n\n【IDLE】"]);
    assert.equal(h.model.requests.length, 2);
    // The other project's terminal input alone: nothing of the anchor's
    // sources fell to the ordinary path.
    assert.deepEqual(h.privateInputs.map((i) => i.terminal), ["other-terminal"]);
    assert.deepEqual(await h.coreRecord(), record);
  },
);

// Gate D, the fixed ledger deleted: the path holds nothing at all when the
// ordinary entry runs (the selection gone, no decision in effect). Core's
// record decides before the path's existence does — a site Core fixed a ledger
// for is not a site that never had one, and an absent path is no evidence that
// no source was ever claimed. Nothing is created in its place, no temporary
// ledger appears, and one diagnostic names Core's own code and the project its
// record names; every private source of that project is kept off the ordinary
// path on the record alone, while the other project serves and Core keeps
// writing. The original file back at the path (the same physical file): the
// entry reads its claims again — the answered source's redelivery stays denied,
// a fresh source is served.
test(
  "D5, the fixed ledger deleted before the ordinary entry: Core's record fences before the path's existence — nothing created at the path, no temporary ledger, one diagnostic naming claude_handover_ledger_replaced, the answered source never takes the ordinary path (ignored, no model request), the other project serves while Core keeps writing; the original file back at the path, the redelivery stays denied and a fresh source is served",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    const h = await harness(t, { file: true, handover: true });
    assert.equal(
      (await h.receive("om_d5", "Remember WORD-d5. Reply OK.", { createdAt: Date.now() })).status,
      "received",
    );
    await replyStored(h, "stored WORD-d5");
    assert.deepEqual(h.outboundText(), ["stored WORD-d5\n\n【IDLE】"]);
    await h.close();
    const record = await h.coreRecord();
    assert.match(record.fileId, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      record.history.map((entry) => entry.handover),
      ["p"],
    );
    const fixed = await h.fileShape();
    // Deleted: the path holds nothing (the original moved aside, kept for the
    // restore below).
    await rename(h.file, join(h.dir, "fixed.sqlite.kept"));
    await assert.rejects(stat(h.file));
    await rm(join(h.dir, "claude-routing.json"));
    await h.dropHandoverRecord();
    const lines = captureDiagnostics(t);
    await h.reopen();
    // Nothing created in its place, no temporary ledger, Core's record not
    // reshaped — and one diagnostic, with Core's own code.
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["fixed.sqlite.kept"]);
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.deepEqual(await h.coreRecord(), record);
    // The answered source again (a redelivery under another event id, and a
    // fresh one of the same project): kept off the ordinary path — the empty
    // path is read as no ledger only where Core has no record. Ignored, no
    // terminal input, no model request, no reply, nothing written anywhere.
    assert.equal(
      (await h.receive("om_d5", "Remember WORD-d5. Reply OK.", { createdAt: Date.now(), eventId: "evt_again" }))
        .status,
      "ignored",
    );
    assert.equal(
      (await h.receive("om_d5x", "a fresh source of the same project", { createdAt: Date.now() })).status,
      "ignored",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(h.privateInputs, []);
    assert.equal(h.model.requests.length, 1);
    assert.equal(h.outbound.length, 1);
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["fixed.sqlite.kept"]);
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊账本未被打开（claude_handover_ledger_replaced）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（p）的私聊暂不走普通路径，其他项目照常。",
      ],
    );
    // Another project serves, and Core keeps writing.
    await h.receive("om_d5q", "other project under a deleted ledger", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    const state = JSON.parse(await readFile(join(h.dir, "state.json"), "utf8"));
    assert.equal(state.projects.find((p) => p.id === "q").status, "paused");
    assert.deepEqual(state.claudeLedger, record);
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["fixed.sqlite.kept"]);
    // The original file back at the path (moved within the same directory:
    // the same physical file): the entry reads its claims again — the answered
    // source's redelivery stays denied, and a fresh source is served.
    await h.close();
    await rename(join(h.dir, "fixed.sqlite.kept"), h.file);
    assert.equal((await h.fileShape()).ino, fixed.ino);
    await h.reopen();
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.equal(
      (await h.receive("om_d5", "Remember WORD-d5. Reply OK.", { createdAt: Date.now(), eventId: "evt_third" }))
        .status,
      "ignored",
    );
    assert.equal(
      (await h.receive("om_d5z", "Remember WORD-d5z. Reply OK.", { createdAt: Date.now() + 1000 })).status,
      "received",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal", "dm-terminal"],
    );
    assert.ok(h.privateInputs[1].text.includes("Remember WORD-d5z. Reply OK."));
    assert.ok(!h.privateInputs.some((i) => i.text.includes("WORD-d5.")));
    assert.equal(h.outbound.length, 1);
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual(await h.strangers(), []);
  },
);

// Gate D, the blocked file moved away before the rollback entry's shape (the
// selection file still there, disabled by the audited switch; no decision in
// effect): Core's record of the block decides before the path's existence
// does. The entry opens nothing and creates nothing in the empty path, one
// diagnostic names Core's own code, and the record-named project's private
// sources stay off the ordinary path on the record alone; the other project
// serves and Core keeps writing. The block is never lifted by the empty path.
test(
  "D6, the blocked file moved away before the rollback entry (a selection file still there, disabled by the switch; no decision in effect): Core's blocked record fences before the path's existence — nothing created at the path, one diagnostic naming claude_handover_ledger_blocked, the record-named project's private sources never take the ordinary path (ignored, no model request), the other project serves while Core keeps writing",
  { timeout: 180000, skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed" },
  async (t) => {
    // The site ran the route without a decision: a ledger with a claim, and
    // no identity in Core (as D2), then the decision blocked the path.
    const h = await harness(t, { file: true });
    assert.equal((await h.receive("om_m7", "Remember WORD-d6. Reply OK.")).status, "received");
    await replyStored(h, "stored WORD-d6");
    assert.equal(await h.coreRecord(), null);
    await h.close();
    const legacy = await h.fileShape();
    await h.addHandover();
    const lines = captureDiagnostics(t);
    await h.reopen();
    const record = await h.coreRecord();
    assert.deepEqual(record.history.map((e) => e.kind), ["blocked"]);
    assert.deepEqual(await h.fileShape(), legacy);
    await h.close();
    // The rollback entry's shape — the selection file still there (carrying
    // its handoff), read as disabled by the audited switch — no decision in
    // effect, and the blocked file moved away: the entry over an empty path.
    await h.dropHandoverRecord();
    await rename(h.file, join(h.dir, "legacy.sqlite.moved"));
    await assert.rejects(stat(h.file));
    await h.reopen({ claudeSelectionFile: false });
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["legacy.sqlite.moved"]);
    assert.equal((await h.snapshot()).ownerPilotClaudeRouting, undefined);
    assert.deepEqual(await h.coreRecord(), record);
    // The record-named project's private sources (the answered one again, and
    // a fresh one): kept off the ordinary path on the record alone. Ignored,
    // no terminal input, no model request, no reply.
    assert.equal(
      (await h.receive("om_m7", "Remember WORD-d6. Reply OK.", { eventId: "evt_again" })).status,
      "ignored",
    );
    assert.equal((await h.receive("om_m8", "under a blocked path left empty", { createdAt: Date.now() })).status, "ignored");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(h.privateInputs, []);
    assert.equal(h.model.requests.length, 1);
    // Only the first turn's reply: no notice either (the ordinary entry's
    // residual notifies nobody — its one diagnostic above is the whole trace).
    assert.equal(h.outbound.length, 1);
    assert.deepEqual(
      lines.filter((line) => /^\[Cingcing\] Claude 私聊(路由未装配|账本未被打开)/.test(line)),
      [
        "[Cingcing] Claude 私聊路由未装配（claude_handover_ledger_untrusted），仅隔离提案中归属可验证的项目 p；账本身份以 Core 记录为准，路径上的文件未被修改；其他项目不受影响。",
        "[Cingcing] Claude 私聊账本未被打开（claude_handover_ledger_blocked）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（p）的私聊暂不走普通路径，其他项目照常。",
      ],
    );
    // Another project serves, and Core keeps writing; the path stays empty.
    await h.receive("om_m9", "other project under a blocked path left empty", {
      app: "cli_other",
      actor: "ou_other",
      chat: "oc_q",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      h.privateInputs.map((i) => i.terminal),
      ["other-terminal"],
    );
    await h.setProjectStatus("q", "paused");
    assert.equal(
      JSON.parse(await readFile(join(h.dir, "state.json"), "utf8")).projects.find((p) => p.id === "q").status,
      "paused",
    );
    assert.deepEqual(await h.coreRecord(), record);
    await assert.rejects(stat(h.file));
    assert.deepEqual(await h.strangers(), ["legacy.sqlite.moved"]);
  },
);

test(
  "a turn still running after the start-notice threshold owes the owner exactly one received-and-processing notice before the outcome",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The model never answers, so the turn runs past the 200 ms threshold
    // and settles only at its own 1.5 s turn timeout: the start notice is
    // observed strictly before the failure notice, never after the settle.
    const h = await harness(t, {
      turnTimeoutMs: 1500,
      startNoticeMs: 200,
      reply: (body) =>
        /WORD-start1/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-start2" },
    });
    const first = await h.receive("om_n1", "Remember WORD-start1. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_n1");
    assert.equal(h.settled("om_n1").delivery, "none");
    assert.equal(h.settled("om_n1").notice, "sent");
    assert.equal(h.outbound.length, 2);
    assert.equal(h.outboundText()[0], claudeStartNoticeText);
    assert.equal(
      h.outboundText()[1],
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
    );
    // Nothing follows the settle: the timer was cleared with it.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(h.outbound.length, 2);
  },
);

test(
  "a turn that settles inside the start-notice threshold sends no start notice",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The production threshold (15 s) is far above one quick fixture turn:
    // only the tagged model reply reaches the wire.
    const h = await harness(t, { startNoticeMs: claudeStartNoticeMs });
    const first = await h.receive("om_n2", "Remember WORD-start3. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-start3");
    assert.deepEqual(h.outboundText(), ["stored WORD-start3\n\n【IDLE】"]);
  },
);

test(
  "a failed start notice leaves the turn's own outcome untouched",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    const h = await harness(t, {
      turnTimeoutMs: 1500,
      startNoticeMs: 200,
      failStartNotice: true,
      reply: (body) =>
        /WORD-start4/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-start5" },
    });
    const first = await h.receive("om_n3", "Remember WORD-start4. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_n3");
    assert.equal(h.settled("om_n3").delivery, "none");
    assert.equal(h.settled("om_n3").notice, "sent");
    // Only the failure notice reached the wire; the swallowed start-notice
    // send left no trace in the ledger or the return shape.
    assert.equal(h.outbound.length, 1);
    assert.equal(
      h.outboundText()[0],
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
    );
  },
);

test(
  "a model reply that still ends with 【执行中】 lands as 【IDLE】 on the managed wire",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The turn is complete when its reply is delivered: a trailing "still
    // running" tag on the model's own text would be false busyness, so the
    // managed delivery must swap it for the idle tag.
    const h = await harness(t, {
      reply: (body) =>
        /WORD-tag1/.test(JSON.stringify(body.messages))
          ? { type: "text", text: "stored WORD-tag1\n\n【执行中】" }
          : { type: "text", text: "stored other" },
    });
    const first = await h.receive("om_t1", "Remember WORD-tag1. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-tag1");
    assert.deepEqual(h.outboundText(), ["stored WORD-tag1\n\n【IDLE】"]);
  },
);

test(
  "a refused failure-notice send keeps the settled outcome and reports notice failed",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The transport refuses every 【阻塞】-tagged send: the turn still settles
    // exactly as it would have, and the settled record names the notice as
    // failed — the failure is observed, never rewritten into a success.
    const h = await harness(t, {
      turnTimeoutMs: 1200,
      failNotice: true,
      reply: (body) =>
        /WORD-fn1/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-fn2" },
    });
    const first = await h.receive("om_f1", "Remember WORD-fn1. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_f1");
    const settled = h.settled("om_f1");
    assert.equal(settled.delivery, "none");
    assert.equal(settled.state, "uncertain");
    assert.equal(settled.notice, "failed");
    // The refused send never reached the wire and no retry loop followed.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(h.outbound.length, 0);
  },
);

test(
  "the failure notice carries the deterministic per-source uuid on the wire",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // A retry of the same source's notice would dedupe against this uuid, so
    // the wire request must carry exactly the value the call site derives —
    // not a random id.
    const h = await harness(t, {
      turnTimeoutMs: 1200,
      reply: (body) =>
        /WORD-un1/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-un2" },
    });
    const first = await h.receive("om_u1", "Remember WORD-un1. Reply OK.");
    assert.equal(first.status, "received");
    await turnSettled(h, "om_u1");
    const noticeRequest = h.outbound.find(
      ({ data }) => JSON.parse(data.content).text.startsWith("【阻塞】"),
    );
    assert.notEqual(noticeRequest, undefined);
    assert.equal(noticeRequest.data.uuid, claudeNoticeUuid("claude-failure-notice", "p", "om_u1"));
  },
);

test(
  "a turn that settles well inside the start-notice threshold stays silent past it",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The production threshold is far above one quick fixture turn: the
    // observation stays open past the threshold, so a timer that survived
    // the settle would be caught firing after the outcome.
    const h = await harness(t, {
      startNoticeMs: claudeStartNoticeMs,
      reply: (body) =>
        /WORD-fast1/.test(JSON.stringify(body.messages))
          ? { type: "text", text: "stored WORD-fast1" }
          : { type: "text", text: "stored other" },
    });
    const start = Date.now();
    const first = await h.receive("om_q1", "Remember WORD-fast1. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-fast1");
    // The observe record's `at` and the local clock share the wall clock; the
    // local anchor undercounts elapsed time, so this wait always ends after
    // the threshold.
    const remaining = h.settled("om_q1").at + claudeStartNoticeMs + 500 - (Date.now() - start);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    await turnSettled(h, "om_q1");
    // The threshold was never crossed before the settle: the settled record
    // observes the start notice as skipped, not silently absent.
    assert.equal(h.settled("om_q1").startNotice, "skipped");
    assert.deepEqual(h.outboundText(), ["stored WORD-fast1\n\n【IDLE】"]);
  },
);

test(
  "a decision-seeking reply keeps its own 【等待决策】 tag through the managed wire",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // 【等待决策】 is a truthful trailing tag of the model's text; the managed
    // delivery must pass it through untouched, neither forcing blocked nor
    // appending idle over it.
    const h = await harness(t, {
      reply: (body) =>
        /WORD-d1/.test(JSON.stringify(body.messages))
          ? { type: "text", text: "方案 A 或方案 B？请回复选择。【等待决策】" }
          : { type: "text", text: "stored other" },
    });
    const first = await h.receive("om_d1", "Remember WORD-d1. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "方案 A 或方案 B？请回复选择。");
    assert.deepEqual(h.outboundText(), ["方案 A 或方案 B？请回复选择。【等待决策】"]);
  },
);

test(
  "an enrollment refused before the turn still owes the owner exactly one blocked notice",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The durable claim is already written when the second source's enroll
    // refuses (a lifecycle row the store keeps for the conversation): without
    // the pre-wait notice the owner would hold a claimed message with zero
    // Feishu output and no ledger turn at all.
    const h = await harness(t);
    const first = await h.receive("om_pw1", "Remember WORD-pw1. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-pw1");
    const db = new DatabaseSync(h.file);
    try {
      const { id } = db.prepare("SELECT id FROM managed_enrollments LIMIT 1").get();
      db.prepare(
        "INSERT INTO managed_enrollment_lifecycle VALUES(?, 'disabled', 'disabled')",
      ).run(id);
    } finally {
      db.close();
    }
    const second = await h.receive("om_pw2", "Remember WORD-pw2. Reply OK.");
    assert.equal(second.status, "received");
    await turnSettled(h, "om_pw2");
    const settled = h.settled("om_pw2");
    assert.equal(settled.delivery, "none");
    assert.equal(settled.state, "blocked");
    assert.equal(settled.code, "enrollment_disabled");
    assert.equal(settled.notice, "sent");
    assert.deepEqual(h.outboundText(), [
      "stored WORD-pw1\n\n【IDLE】",
      "【阻塞】这条消息没有执行（状态：blocked，代码：enrollment_disabled）。",
    ]);
    // No second model turn: the refusal happened before any launch.
    assert.equal((await h.ledger()).receipts.length, 1);
  },
);

test(
  "a dispatch refused before the turn still owes the owner exactly one blocked notice",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The enrollment is reusable (its row still matches), but the admission
    // refuses: the enabled_after bump makes every new dispatch land before
    // the enrollment's enabled sequence. Again a claimed source, no launch,
    // and — before the fix — no word to the owner.
    const h = await harness(t);
    const first = await h.receive("om_pt1", "Remember WORD-pt1. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-pt1");
    const db = new DatabaseSync(h.file);
    try {
      db.prepare("UPDATE managed_enrollments SET enabled_after = 1000000").run();
    } finally {
      db.close();
    }
    const second = await h.receive("om_pt2", "Remember WORD-pt2. Reply OK.");
    assert.equal(second.status, "received");
    await turnSettled(h, "om_pt2");
    const settled = h.settled("om_pt2");
    assert.equal(settled.delivery, "none");
    assert.equal(settled.state, "blocked");
    assert.equal(settled.code, "existing_journal_task");
    assert.equal(settled.notice, "sent");
    assert.deepEqual(h.outboundText(), [
      "stored WORD-pt1\n\n【IDLE】",
      "【阻塞】这条消息没有执行（状态：blocked，代码：existing_journal_task）。",
    ]);
    assert.equal((await h.ledger()).receipts.length, 1);
  },
);

test(
  "a hung start-notice send holds the reply path until it settles",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The threshold fires at 200 ms and the transport holds that send open;
    // the turn settles at its 1.2 s timeout. The failure notice must not slip
    // past the still-open start notice: the owner reads the outcome only
    // after the in-flight sentence resolved, in wire order.
    const h = await harness(t, {
      turnTimeoutMs: 1200,
      startNoticeMs: 200,
      deferStartNotice: true,
      reply: (body) =>
        /WORD-sn1/.test(JSON.stringify(body.messages))
          ? null
          : { type: "text", text: "stored WORD-sn2" },
    });
    const first = await h.receive("om_sn1", "Remember WORD-sn1. Reply OK.");
    assert.equal(first.status, "received");
    await new Promise((resolve) => setTimeout(resolve, 1800));
    // The settle has long happened; nothing may follow it while the start
    // notice's own send is still in flight.
    assert.equal(h.outbound.length, 0);
    h.releaseStartNotice();
    await turnSettled(h, "om_sn1");
    const settled = h.settled("om_sn1");
    assert.equal(settled.delivery, "none");
    assert.equal(settled.notice, "sent");
    assert.equal(settled.startNotice, "sent");
    assert.deepEqual(h.outboundText(), [
      claudeStartNoticeText,
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
    ]);
  },
);

test(
  "a refused start-notice send is observed as failed and the reply still lands",
  {
    timeout: 180000,
    skip: claudeExecutable ? false : "Claude Code 2.1.81 is not installed",
  },
  async (t) => {
    // The threshold fires and its send is refused; the turn itself succeeds.
    // The refused start notice is observed as failed on the observe record,
    // and the model reply lands exactly as it would have without the knob.
    const h = await harness(t, { startNoticeMs: 200, failStartNotice: true });
    const first = await h.receive("om_sn3", "Remember WORD-sn3. Reply OK.");
    assert.equal(first.status, "received");
    await replyStored(h, "stored WORD-sn3");
    await turnSettled(h, "om_sn3");
    const settled = h.settled("om_sn3");
    assert.equal(settled.startNotice, "failed");
    assert.equal(settled.delivery, "sent");
    assert.deepEqual(h.outboundText(), ["stored WORD-sn3\n\n【IDLE】"]);
    assert.equal((await h.ledger()).receipts.length, 1);
  },
);
