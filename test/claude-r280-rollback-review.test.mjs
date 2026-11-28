// Independent re-verification (review only) of the Claude line's rollback, in
// process, on isolated state (stand-in layer; the packaged entry as a process
// is verified apart in test/claude-r280-rollback-review-fallback-entry.test.mjs,
// and the installed loader apart again):
//   1. red evidence, kept: the candidate's ordinary entry persists -> a full
//      exit -> the r13 ordinary release (772e40f, an exported tree) reopens the
//      same state directory, writes Core -> a full exit -> the candidate
//      reopens. r13 carries no Claude code, so it serves an old claimed source
//      again (the test fails on that gap, by design).
//   2. green, the candidate lineage's own rollback target (the same ordinary
//      entry): the old sent and uncertain sources are refused at their first
//      redelivery, the ledger keeps its identity, a Core write and a restart
//      keep every record, the other project serves.
//   3. the rollback target's ledger path missing / replaced / unreadable /
//      emptied / not a database, with Core's records present.
//   4. a residual selection naming the anchor project and another project's
//      own Claude route: is that route stopped by the rollback (b), and what
//      becomes of it when the ledger is missing or replaced (a) — the other
//      project's already-answered source must stay refused (R3; red evidence,
//      kept, on a tree where it is served again).
// Isolated throughout: a temporary directory, the loopback model behind the
// real Claude CLI fixture, a Feishu stand-in. Nothing here reaches production,
// Feishu or a real model; the rollback tree is read-only.
//
//   CINGCING_REVIEW_CANDIDATE   candidate src/ directory (default: this tree)
//   CINGCING_REVIEW_ROLLBACK    r13 src/ directory (default: /tmp/r280rr/r13/src;
//                               empty string skips the r13 evidence)
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../src/core.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { ownerPilotApprovalId, ownerPilotChannelId } from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { claudeLedgerPathIdentity } from "../src/managed-claude-ledger.mjs";
import { claudeLedgerFileId, claudeLedgerPhase } from "../src/managed-claude-ledger-identity.mjs";

const skip = process.env.CINGCING_REVIEW_ROLLBACK === "" ? "no rollback tree" : false;
const CANDIDATE = process.env.CINGCING_REVIEW_CANDIDATE;
const ROLLBACK = process.env.CINGCING_REVIEW_ROLLBACK ?? "/tmp/r280rr/r13/src";
const load = (root, file) =>
  import(root ? pathToFileURL(join(root, file)).href : "../src/" + file);
const candidate = {
  main: await load(CANDIDATE, "main.mjs"),
  Connection: (await load(CANDIDATE, "feishu.mjs")).FeishuConnection,
};
const rollback = skip
  ? null
  : {
      main: await load(ROLLBACK, "main.mjs"),
      Connection: (await load(ROLLBACK, "feishu.mjs")).FeishuConnection,
    };

// Only the qualified CLI build, only against the loopback model fixture.
const claudeExecutable = await (async () => {
  for (const candidatePath of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidatePath);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const options = {
  timeout: 240000,
  skip: claudeExecutable ? skip : "Claude Code 2.1.81 is not installed",
};

const eventually = async (what, ms = 120000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const value = await what();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting for " + what);
};

// What a file is, physically and byte for byte.
const fileShape = async (file) => {
  const shape = await stat(file, { bigint: true });
  return {
    sha: createHash("sha256").update(await readFile(file)).digest("hex"),
    ino: String(shape.ino),
    birthtimeNs: String(shape.birthtimeNs),
    size: Number(shape.size),
    mode: Number(shape.mode) % 512,
  };
};

// Every row of every table, read-only, comparable across openings.
const dump = async (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const out = { user_version: db.prepare("PRAGMA user_version").get().user_version };
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all()) {
      const statement = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
      statement.setReadBigInts(true);
      out[name] = statement
        .all()
        .map((row) =>
          JSON.parse(
            JSON.stringify(row, (_, v) => (typeof v === "bigint" ? { integer: v.toString() } : v)),
          ),
        )
        .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    }
    return out;
  } finally {
    db.close();
  }
};
// The reply receipts an operator reconciles: source -> delivery state.
const receipts = async (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT m.source_key AS source, y.state, y.attempt_id AS attempt, y.external_message_id AS external
         FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id
         JOIN managed_turns t ON t.id=o.turn_id JOIN messages m ON m.id=t.message
         ORDER BY m.source_key, o.seq`,
      )
      .all()
      .map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};
const claims = async (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at")
      .all()
      .map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};

const profile = (executable, endpoint) => ({
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
  endpoint,
});

// The anchor project's pilot, formally closed, and the trusted decision in
// effect, as the test/claude-routing-entry.test.mjs harness seeds them.
const seedHandover = async (stateFile, workspacePath) => {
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
  const handoff = {
    version: 1,
    anchorDigest: handoverDigest(pilotAnchor),
    activationsDigest: handoverDigest([activation]),
  };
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

// `routes` names the projects the selection file binds to the Claude route:
// the anchor project (through its handoff) and, optionally, the other project
// through a plain binding of its own (no handoff, pinned by its first source).
async function site(t, { selectionFile = true, routes = ["p"] } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-r280-review-")));
  const model = await localModel((body) => {
    const wire = JSON.stringify(body.messages);
    const word = /WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none";
    return { type: "text", text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + word };
  });
  const workspace = join(dir, "private");
  const other = join(dir, "other");
  await Promise.all([mkdir(workspace), mkdir(other)]);
  const live = new Set();
  const diagnostics = [];
  const originalError = console.error;
  console.error = (...args) => diagnostics.push(args.map(String).join(" "));
  t.after(async () => {
    console.error = originalError;
    for (const instance of live) {
      try {
        await instance.close();
      } catch {}
    }
    await model.close();
    await rm(dir, { recursive: true, force: true });
  });
  const stateFile = join(dir, "state.json");
  const store = new Store(stateFile);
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
        { id: "dm-agent", label: "私聊对象", workspacePath, worktreeId: id + "-dm-worktree", terminalHandle: terminal, harness: "codex" },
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
  const handoff = await seedHandover(stateFile, workspace);
  // The selection file the ordinary entry reads: the route for p, carrying
  // the handoff matching the Core record.
  const selection = {
    projects: [
      { projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", handoff },
      ...(routes.includes("q")
        ? [{ projectId: "q", ownerId: "ou_other", appId: "cli_other" }]
        : []),
    ],
    profile: profile(claudeExecutable, model.endpoint),
  };
  if (selectionFile)
    await writeFile(join(dir, "claude-routing.json"), JSON.stringify(selection), { mode: 0o600 });

  const outbound = [];
  const privateInputs = [];
  const handlers = new Map();
  const observed = new Map();
  let restFailures = 0;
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
            const send = { request, appId: this.appId, failed: false };
            outbound.push(send);
            // A failed send is a transport error after the request left: the
            // route cannot know whether Feishu got it.
            if (restFailures > 0) {
              restFailures--;
              send.failed = true;
              throw Object.assign(new Error("FEISHU_SEND_FAILED"), { code: "TRANSPORT_ERROR" });
            }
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
  const panelHandlers = new Map();
  const host = {
    host: {
      has: () => true,
      call: async (name, input) => {
        if (name !== "secrets.get") return {};
        return ["app:p", "app:q"].includes(input.key) ? { value: "fixture-local-only" } : {};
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
  const activate = async (which, overrides = {}) => {
    const instance = await which.main.activatePlugin(host, {
      stateDirectory: dir,
      ...overrides,
      orca: {
        send: async (p, text) => {
          privateInputs.push({ terminal: p.terminalHandle, text });
          return { status: "input_accepted" };
        },
      },
      connectionFactory: (config) =>
        new which.Connection({
          ...config,
          sdk,
          onMessage: (event, context) => observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
        }),
    });
    live.add(instance);
    await instance.recovery;
    return instance;
  };
  const attempt = (which, overrides) =>
    activate(which, overrides).then(
      (instance) => ({ opened: true, instance }),
      (error) => ({ opened: false, code: error?.code ?? null, message: String(error?.message ?? error) }),
    );
  const close = async (instance) => {
    live.delete(instance);
    await instance.close();
  };
  const receive = async (
    messageId,
    text,
    { chat = "oc_dm", type = "p2p", app = "cli_fixture", actor = "ou_owner", eventId = "evt_" + messageId, createdAt = Date.now() } = {},
  ) => {
    observed.delete(app);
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
    );
    await Promise.resolve();
    return observed.get(app);
  };
  const file = join(dir, "managed-claude.sqlite");
  return {
    dir,
    file,
    model,
    outbound,
    privateInputs,
    diagnostics,
    activate,
    attempt,
    close,
    receive,
    failNextSend: () => {
      restFailures++;
    },
    fileShape: () => fileShape(file),
    identity: () => claudeLedgerPathIdentity(file),
    dump: () => dump(file),
    receipts: () => receipts(file),
    claims: () => claims(file),
    listing: () => readdir(dir),
    core: async () => JSON.parse(await readFile(stateFile, "utf8")),
    snapshot: () => panelHandlers.get("snapshot")(),
    // One Claude turn whose reply reached Feishu (sent).
    async sentTurn(messageId, word) {
      const result = await receive(messageId, `Remember ${word}. Reply OK.`);
      await eventually(async () => (await receipts(file)).some((r) => r.source === messageId && r.state === "sent"), 180000);
      return result;
    },
    // One Claude turn whose reply's send ended unknown (uncertain).
    async uncertainTurn(messageId, word) {
      restFailures++;
      const result = await receive(messageId, `Remember ${word}. Reply OK.`);
      await eventually(async () => (await receipts(file)).some((r) => r.source === messageId && r.state === "uncertain"), 180000);
      return result;
    },
  };
}

// The receipts and claims the rollback must preserve, as the candidate left
// them: one reply sent, one reply's send ended unknown.
const CARRIED_KEYS = ["claudeLedger", "ownerPilotClaudeHandover", "ownerPilotLedger", "managedRuntimeRoutes"];
const carried = (core) => Object.fromEntries(CARRIED_KEYS.map((k) => [k, core[k]]));

test(
  "rollback acceptance: the candidate's ordinary entry persists -> exit -> r13 ordinary reopens and writes Core -> exit -> the candidate reopens: identity, claims, sent and uncertain receipts carried; an old source's first redelivery under r13 never re-runs",
  options,
  async (t) => {
    const h = await site(t);
    const first = await h.activate(candidate);
    assert.equal((await h.sentTurn("om_r1", "WORD-r1")).status, "received");
    assert.equal((await h.uncertainTurn("om_r2", "WORD-r2")).status, "received");
    await h.close(first);
    const exit = {
      shape: await h.fileShape(),
      bytes: await readFile(h.file),
      identity: await h.identity(),
      core: await h.core(),
      ledger: await h.dump(),
      claims: await h.claims(),
      receipts: await h.receipts(),
    };
    assert.equal(claudeLedgerPhase(exit.core), "fixed", JSON.stringify(exit.core.claudeLedger));
    assert.equal(claudeLedgerFileId(exit.core), exit.identity);
    assert.deepEqual(
      exit.receipts.map((r) => [r.source, r.state]),
      [
        ["om_r1", "sent"],
        ["om_r2", "uncertain"],
      ],
    );
    assert.deepEqual(
      exit.claims.map((c) => [c.project, c.messageId]),
      [
        ["p", "om_r1"],
        ["p", "om_r2"],
      ],
    );

    // Rollback: the r13 ordinary release on the same state directory.
    const back = await h.attempt(rollback);
    assert.equal(back.opened, true, "r13 activates on the candidate's state directory: " + back.message);
    // A normal Core write under r13 (another project paused, then resumed).
    await back.instance.store.transact((s) => {
      s.projects.find((p) => p.id === "q").status = "paused";
    });
    await back.instance.store.transact((s) => {
      s.projects.find((p) => p.id === "q").status = "active";
    });
    const afterRollbackWrite = await h.core();
    // The unknown top-level records are carried untouched by an old writer.
    assert.deepEqual(carried(afterRollbackWrite), carried(exit.core));
    // r13 never opens the ledger: same physical file, same bytes, same rows.
    assert.deepEqual(await h.fileShape(), exit.shape);
    assert.deepEqual(await h.dump(), exit.ledger);

    // The old source's first redelivery under r13: a source the candidate
    // claimed and answered must not run again, by any path. Observed under
    // another event id and under the original one.
    const gaps = [];
    const brief = (inputs) => inputs.map((i) => ({ terminal: i.terminal, bytes: i.text.length }));
    const coreMessagesFor = async (source) =>
      ((await h.core()).messages ?? []).filter((m) => m.source?.messageId === source).map((m) => [m.direction, m.kind, m.status]);
    const deliveriesFor = async (source) =>
      ((await h.core()).deliveries ?? []).filter((d) => d.source?.messageId === source).map((d) => [d.kind, d.status]);
    let from = h.privateInputs.length;
    const redelivery = await h.receive("om_r1", "Remember WORD-r1. Reply OK.", { eventId: "evt_redelivery-1" });
    await new Promise((r) => setTimeout(r, 1500));
    const rerun = brief(h.privateInputs.slice(from).filter((i) => i.terminal === "dm-terminal"));
    const recorded = await coreMessagesFor("om_r1");
    t.diagnostic(
      "r13 redelivery of om_r1 (other event id): status=" + JSON.stringify(redelivery) +
        " ordinary-path terminal sends=" + JSON.stringify(rerun) +
        " Core messages for the source=" + JSON.stringify(recorded) +
        " Core deliveries for the source=" + JSON.stringify(await deliveriesFor("om_r1")),
    );
    if (rerun.length) gaps.push("r13 sent the already-answered Claude source om_r1 down the ordinary path (" + rerun.length + " terminal input)");
    if (recorded.length) gaps.push("r13 recorded the already-answered Claude source om_r1 as a new inbound Core message: " + JSON.stringify(recorded));
    // The original event id, as Feishu would redeliver it.
    from = h.privateInputs.length;
    const sameEvent = await h.receive("om_r1", "Remember WORD-r1. Reply OK.");
    await new Promise((r) => setTimeout(r, 1500));
    const rerunSame = brief(h.privateInputs.slice(from).filter((i) => i.terminal === "dm-terminal"));
    t.diagnostic(
      "r13 redelivery of om_r1 (original event id): status=" + JSON.stringify(sameEvent) +
        " ordinary-path terminal sends=" + JSON.stringify(rerunSame) +
        " Core messages for the source=" + JSON.stringify(await coreMessagesFor("om_r1")),
    );
    if (rerunSame.length) gaps.push("r13 re-ran om_r1 again under its original event id (" + rerunSame.length + " terminal input)");
    // The source whose reply ended unknown: also already claimed.
    from = h.privateInputs.length;
    const unknown = await h.receive("om_r2", "Remember WORD-r2. Reply OK.", { eventId: "evt_redelivery-r2" });
    await new Promise((r) => setTimeout(r, 1500));
    const rerunUnknown = brief(h.privateInputs.slice(from).filter((i) => i.terminal === "dm-terminal"));
    t.diagnostic(
      "r13 redelivery of om_r2 (uncertain receipt): status=" + JSON.stringify(unknown) +
        " ordinary-path terminal sends=" + JSON.stringify(rerunUnknown),
    );
    if (rerunUnknown.length) gaps.push("r13 re-ran om_r2, whose reply's send ended unknown (" + rerunUnknown.length + " terminal input)");
    // An unrelated project keeps its ordinary path under r13.
    await h.receive("om_q1", "hello other", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
    await eventually(() => h.privateInputs.some((i) => i.terminal === "other-terminal"));
    await h.close(back.instance);
    const afterRollback = { shape: await h.fileShape(), core: await h.core(), ledger: await h.dump() };
    assert.deepEqual(afterRollback.shape, exit.shape);
    assert.deepEqual(afterRollback.ledger, exit.ledger);
    assert.deepEqual(carried(afterRollback.core), carried(exit.core));

    // Reopen: the candidate's ordinary entry on the rolled-back directory.
    const reopened = await h.attempt(candidate);
    assert.equal(reopened.opened, true, "the candidate reopens after r13: " + reopened.message);
    assert.deepEqual(await h.identity(), exit.identity);
    const reopenedShape = await h.fileShape();
    if (reopenedShape.sha !== exit.shape.sha) {
      // Where the bytes moved: the SQLite header's counters or content.
      const now = await readFile(h.file);
      const offsets = [];
      for (let i = 0; i < Math.max(now.length, exit.bytes.length); i++)
        if (now[i] !== exit.bytes[i]) offsets.push(i);
      const reopenedLedger = await h.dump();
      const changedTables = Object.keys(exit.ledger).filter((k) => JSON.stringify(reopenedLedger[k]) !== JSON.stringify(exit.ledger[k]));
      t.diagnostic(
        "reopen changed the ledger bytes: size " + exit.shape.size + " -> " + reopenedShape.size +
          " differing byte offsets=" + JSON.stringify(offsets.slice(0, 40)) + (offsets.length > 40 ? " …(" + offsets.length + ")" : "") +
          " header: changeCounter@" + now.readUInt32BE(24) + " schemaCookie@" + now.readUInt32BE(40) +
          " changed tables=" + JSON.stringify(changedTables),
      );
      assert.deepEqual(changedTables, [], "the reopen changed ledger rows");
    }
    // A writable reopen touches the SQLite header counters alone; the file is
    // the same physical file with the same rows.
    assert.equal(reopenedShape.ino, exit.shape.ino);
    assert.equal(reopenedShape.birthtimeNs, exit.shape.birthtimeNs);
    assert.equal(reopenedShape.size, exit.shape.size);
    assert.deepEqual(await h.dump(), exit.ledger);
    const record = await h.core();
    assert.equal(claudeLedgerPhase(record), "fixed");
    assert.equal(claudeLedgerFileId(record), exit.identity);
    // The old claims still refuse the redelivered sources; the receipts are
    // the same rows.
    const dmBefore = h.privateInputs.filter((i) => i.terminal === "dm-terminal").length;
    const requestsBefore = h.model.requests.length;
    const again = await h.receive("om_r1", "Remember WORD-r1. Reply OK.", { eventId: "evt_redelivery-2" });
    const again2 = await h.receive("om_r2", "Remember WORD-r2. Reply OK.", { eventId: "evt_redelivery-3" });
    await new Promise((r) => setTimeout(r, 1500));
    t.diagnostic(
      "candidate redelivery after rollback: om_r1=" + JSON.stringify(again) + " om_r2=" + JSON.stringify(again2) +
        " new terminal sends=" + JSON.stringify(brief(h.privateInputs.filter((i) => i.terminal === "dm-terminal").slice(dmBefore))) +
        " new model requests=" + (h.model.requests.length - requestsBefore),
    );
    assert.deepEqual(
      (await h.receipts()).map((r) => [r.source, r.state]),
      [
        ["om_r1", "sent"],
        ["om_r2", "uncertain"],
      ],
    );
    assert.deepEqual(
      (await h.claims()).map((c) => [c.project, c.messageId]),
      [
        ["p", "om_r1"],
        ["p", "om_r2"],
      ],
    );
    assert.equal(h.model.requests.length - requestsBefore, 0, "a redelivered old source ran a model turn after the reopen");
    assert.equal(h.privateInputs.filter((i) => i.terminal === "dm-terminal").length - dmBefore, 0);
    await h.close(reopened.instance);
    assert.deepEqual(await h.identity(), exit.identity);
    const closedLedger = await h.dump();
    t.diagnostic(
      "after the reopened instance's close: changed tables=" +
        JSON.stringify(Object.keys(exit.ledger).filter((k) => JSON.stringify(closedLedger[k]) !== JSON.stringify(exit.ledger[k]))),
    );
    assert.deepEqual(gaps, [], "rollback package gaps:\n  " + gaps.join("\n  "));
    t.diagnostic("directory: " + JSON.stringify(await h.listing()));
    t.diagnostic("diagnostics: " + JSON.stringify(h.diagnostics));
  },
);

// ---------------------------------------------------------------------------
// The candidate lineage's own rollback target (what prepare stages as
// <stage>/rollback): the same ordinary entry. Two shapes, kept apart:
//  - "composed": the packaged fallback's real behaviour. The fallback entry
//    passes {claudeSelectionFile:false} to src/main.mjs's default export,
//    activate(orca), which drops it — so a residual claude-routing.json
//    re-composes the route exactly as the candidate's ordinary entry does;
//  - "E3b option shape": activatePlugin(host, {claudeSelectionFile:false}) in
//    process — the switch the fallback entry passes and the release notes
//    describe, which no packaged artefact reaches today.
const rollbackShapes = {
  "composed from the residual selection file (the packaged fallback's real behaviour)": {
    overrides: {},
    // A composed route has no panel key of its own.
    code: null,
    // A ledger the route refuses to trust: the typed refusal on the panel; the
    // same file no longer holding a ledger has a code of its own.
    isolatedCode: "claude_handover_ledger_replaced",
    damageCode: "claude_handover_ledger_damaged",
    newAnchorSource: "received",
    otherRoute: "claude",
  },
  "E3b option shape (claudeSelectionFile:false, in process only)": {
    overrides: { claudeSelectionFile: false },
    code: "claude_handover_without_route",
    isolatedCode: "claude_handover_without_route",
    newAnchorSource: "ignored",
    otherRoute: "ordinary",
  },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const brief = (inputs) => inputs.map((i) => [i.terminal, i.text.length]);
const dmSends = (h) => h.privateInputs.filter((i) => i.terminal === "dm-terminal");
const otherSends = (h) => h.privateInputs.filter((i) => i.terminal === "other-terminal");
// A source is refused by status "ignored" (a fenced or claimed source the
// suspension answers) or "duplicate" (a message id the composed route saw).
const status = (r) => r?.status ?? r;
const refusedStatus = (r) => ["ignored", "duplicate"].includes(status(r));
const noticeText = (send) => {
  try {
    return JSON.parse(send.request?.data?.content ?? "{}").text ?? null;
  } catch {
    return null;
  }
};
const RECEIPTS = [
  ["om_g1", "sent"],
  ["om_g2", "uncertain"],
];
const receiptRows = async (h) => (await h.receipts()).map((r) => [r.source, r.state]);
// What Core recorded for one source (the ordinary path records an inbound
// message and a delivery; the Claude route records neither).
const coreRecordsFor = async (h, source) => {
  const core = await h.core();
  return {
    messages: (core.messages ?? []).filter((m) => m.source?.messageId === source).map((m) => [m.direction, m.kind, m.status]),
    deliveries: (core.deliveries ?? []).filter((d) => d.source?.messageId === source).map((d) => [d.kind, d.status]),
  };
};

for (const [shapeName, shape] of Object.entries(rollbackShapes))
  test(
    `green, the candidate lineage's rollback target (${shapeName}): the old sent and uncertain sources are refused at their first redelivery, the ledger keeps its identity, a Core write and a restart keep every record, the other project serves`,
    options,
    async (t) => {
      const h = await site(t);
      const first = await h.activate(candidate);
      assert.equal((await h.sentTurn("om_g1", "WORD-g1")).status, "received");
      assert.equal((await h.uncertainTurn("om_g2", "WORD-g2")).status, "received");
      await h.close(first);
      const exit = {
        identity: await h.identity(),
        core: await h.core(),
        ledger: await h.dump(),
        claims: await h.claims(),
        receipts: await h.receipts(),
      };
      assert.equal(claudeLedgerPhase(exit.core), "fixed");
      assert.equal(claudeLedgerFileId(exit.core), exit.identity);
      assert.deepEqual(exit.receipts.map((r) => [r.source, r.state]), RECEIPTS);

      // The rollback target opens the directory the candidate left.
      const back = await h.attempt(candidate, shape.overrides);
      assert.equal(back.opened, true, back.message);
      const panel = (await h.snapshot()).ownerPilotClaudeRouting ?? null;
      t.diagnostic(`panel under the rollback target: ${JSON.stringify(panel)}`);
      assert.equal(panel?.code ?? null, shape.code);
      if (panel) assert.deepEqual([panel.projectId, panel.status, panel.fenced], ["p", "suspended", true]);
      // The first redelivery of each old source: under another event id and
      // under the original one.
      const mark = { dm: dmSends(h).length, other: otherSends(h).length, requests: h.model.requests.length, outbound: h.outbound.length };
      const recordsBefore = { g1: await coreRecordsFor(h, "om_g1"), g2: await coreRecordsFor(h, "om_g2") };
      const firstCopies = [
        await h.receive("om_g1", "Remember WORD-g1. Reply OK.", { eventId: "evt_again-1" }),
        await h.receive("om_g2", "Remember WORD-g2. Reply OK.", { eventId: "evt_again-2" }),
        await h.receive("om_g1", "Remember WORD-g1. Reply OK."),
        await h.receive("om_g2", "Remember WORD-g2. Reply OK."),
      ];
      await sleep(1500);
      const notices = h.outbound.slice(mark.outbound);
      t.diagnostic(
        `first redeliveries under the rollback target: ${JSON.stringify(firstCopies)}` +
          ` new terminal sends=${JSON.stringify(brief(h.privateInputs.slice(mark.dm + mark.other)))}` +
          ` new model requests=${h.model.requests.length - mark.requests}` +
          ` notices=${JSON.stringify(notices.map(noticeText))}`,
      );
      assert.ok(firstCopies.every(refusedStatus), "an old source's first redelivery was not refused: " + JSON.stringify(firstCopies));
      assert.equal(dmSends(h).length - mark.dm, 0, "an old source took the ordinary path under the rollback target");
      assert.equal(h.model.requests.length - mark.requests, 0, "an old source ran a model turn under the rollback target");
      assert.deepEqual(
        { g1: await coreRecordsFor(h, "om_g1"), g2: await coreRecordsFor(h, "om_g2") },
        recordsBefore,
        "an old source was recorded as a new Core message under the rollback target",
      );
      // The suspension's one owner notice, and nothing else.
      assert.ok(notices.length <= 1, "more than the one owner notice: " + notices.length);
      for (const notice of notices) assert.match(noticeText(notice) ?? "", /Claude 私聊路由已暂停/);
      // The file at the path is still the one Core fixed; the route's durable
      // rows are the candidate's.
      assert.equal(await h.identity(), exit.identity);
      const underRollback = await h.core();
      assert.equal(claudeLedgerFileId(underRollback), exit.identity);
      assert.equal(claudeLedgerPhase(underRollback), "fixed");
      assert.deepEqual(await h.claims(), exit.claims);
      assert.deepEqual(await receiptRows(h), RECEIPTS);

      // A normal Core write under the rollback target (another project paused,
      // then resumed), a full exit, and a restart in the same shape.
      await back.instance.store.transact((s) => {
        s.projects.find((p) => p.id === "q").status = "paused";
      });
      await back.instance.store.transact((s) => {
        s.projects.find((p) => p.id === "q").status = "active";
      });
      await h.close(back.instance);
      const again = await h.attempt(candidate, shape.overrides);
      assert.equal(again.opened, true, again.message);
      const restarted = await h.core();
      assert.deepEqual(carried(restarted), carried(exit.core));
      assert.equal(await h.identity(), exit.identity);
      assert.deepEqual(await h.claims(), exit.claims);
      assert.deepEqual(await receiptRows(h), RECEIPTS);
      // Rows other than the route's own fence bookkeeping are the candidate's.
      const restartedLedger = await h.dump();
      const changed = Object.keys(exit.ledger).filter((k) => JSON.stringify(restartedLedger[k]) !== JSON.stringify(exit.ledger[k]));
      t.diagnostic(
        `after the Core write and the restart: changed tables=${JSON.stringify(changed)}` +
          ` fenced sources=${JSON.stringify(restartedLedger.claude_fenced_sources)}`,
      );
      assert.deepEqual(changed.filter((k) => k !== "claude_fenced_sources"), [], "the Core write and the restart changed ledger rows");

      // After the restart the old sources are still refused.
      const mark2 = { dm: dmSends(h).length, requests: h.model.requests.length };
      const afterRestart = [
        await h.receive("om_g1", "Remember WORD-g1. Reply OK.", { eventId: "evt_again-3" }),
        await h.receive("om_g2", "Remember WORD-g2. Reply OK.", { eventId: "evt_again-4" }),
      ];
      await sleep(1500);
      t.diagnostic(`redeliveries after the restart: ${JSON.stringify(afterRestart)}`);
      assert.ok(afterRestart.every(refusedStatus), "an old source was not refused after the restart: " + JSON.stringify(afterRestart));
      assert.equal(dmSends(h).length - mark2.dm, 0);
      assert.equal(h.model.requests.length - mark2.requests, 0);
      assert.deepEqual(await h.claims(), exit.claims);
      assert.deepEqual(await receiptRows(h), RECEIPTS);

      // Isolation: the other project keeps its ordinary path.
      const markQ = otherSends(h).length;
      const other = await h.receive("om_q1", "hello other", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
      await eventually(() => otherSends(h).length > markQ, 30000);
      assert.equal(status(other), "received");
      assert.match(otherSends(h).at(-1).text, /"text":"hello other"/);
      // The named scope: another private chat of the anchor project keeps the
      // ordinary path (the fence is the anchor's own chat alone).
      const markOtherChat = dmSends(h).length;
      const otherChat = await h.receive("om_g5", "another chat of the anchor project", { chat: "oc_other" });
      await eventually(() => dmSends(h).length > markOtherChat, 30000).catch(() => {});
      t.diagnostic(
        `another chat of the anchor project: ${JSON.stringify(otherChat)}` +
          ` new dm-terminal sends=${JSON.stringify(brief(dmSends(h).slice(markOtherChat)))}`,
      );
      assert.equal(status(otherChat), "received");
      assert.ok(dmSends(h).slice(markOtherChat).some((i) => /another chat of the anchor project/.test(i.text)), "another chat of the anchor project was fenced");
      // A new anchor-chat source: turned on the re-composed route, or fenced
      // by the suspension — never the ordinary path.
      const mark3 = { dm: dmSends(h).length, requests: h.model.requests.length };
      const fresh = await h.receive("om_g6", "Remember WORD-g6. Reply OK.", { eventId: "evt_g6" });
      await sleep(1500);
      t.diagnostic(
        `a new anchor-chat source: ${JSON.stringify(fresh)} new model requests=${h.model.requests.length - mark3.requests}` +
          ` new dm-terminal sends=${dmSends(h).length - mark3.dm}`,
      );
      assert.equal(status(fresh), shape.newAnchorSource);
      assert.equal(dmSends(h).length - mark3.dm, 0, "a new anchor-chat source took the ordinary path");
      assert.equal(h.model.requests.length - mark3.requests, shape.newAnchorSource === "received" ? 1 : 0);
      await h.close(again.instance);
      assert.deepEqual(carried(await h.core()), carried(exit.core));
      assert.equal(await h.identity(), exit.identity);
      assert.deepEqual((await receiptRows(h)).filter(([source]) => source !== "om_g6"), RECEIPTS);
      assert.deepEqual(
        (await h.claims()).filter((c) => c.messageId !== "om_g6"),
        exit.claims,
      );
      t.diagnostic("diagnostics: " + JSON.stringify(h.diagnostics));
    },
  );

// A residual selection naming the anchor project and the other project's own
// Claude route (b): does the rollback stop the other route?
for (const [shapeName, shape] of Object.entries(rollbackShapes))
  test(
    `(b) a residual selection naming the anchor project and the other project's own Claude route, the candidate lineage's rollback target (${shapeName}): the other route is ${shape.otherRoute === "claude" ? "composed again, as before the rollback" : "not composed: its new sources take the ordinary path"}`,
    options,
    async (t) => {
      const h = await site(t, { routes: ["p", "q"] });
      const first = await h.activate(candidate);
      assert.equal((await h.sentTurn("om_p1", "WORD-p1")).status, "received");
      const q1 = await h.receive("om_q1", "Remember WORD-q1. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
      await eventually(async () => (await receiptRows(h)).some(([source, state]) => source === "om_q1" && state === "sent"), 180000);
      assert.equal(status(q1), "received");
      assert.equal(h.privateInputs.length, 0, "the other project's private source took the ordinary path before the rollback");
      assert.equal(h.model.requests.length, 2);
      await h.close(first);
      const exit = { claims: await h.claims(), receipts: await receiptRows(h) };
      assert.deepEqual(exit.receipts, [
        ["om_p1", "sent"],
        ["om_q1", "sent"],
      ]);

      const back = await h.attempt(candidate, shape.overrides);
      assert.equal(back.opened, true, back.message);
      const panel = (await h.snapshot()).ownerPilotClaudeRouting ?? null;
      const mark = { dm: dmSends(h).length, other: otherSends(h).length, requests: h.model.requests.length };
      const qFresh = await h.receive("om_q2", "Remember WORD-q2. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
      await eventually(
        () => (shape.otherRoute === "claude" ? h.model.requests.length > mark.requests : otherSends(h).length > mark.other),
        60000,
      ).catch(() => {});
      await sleep(1500);
      const pOld = await h.receive("om_p1", "Remember WORD-p1. Reply OK.", { eventId: "evt_p1-again" });
      const qOld = await h.receive("om_q1", "Remember WORD-q1. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other", eventId: "evt_q1-again" });
      await sleep(1500);
      t.diagnostic(
        `panel=${JSON.stringify(panel)} other project's new source=${JSON.stringify(qFresh)}` +
          ` new model requests=${h.model.requests.length - mark.requests}` +
          ` new other-terminal sends=${JSON.stringify(brief(otherSends(h).slice(mark.other)))}` +
          ` old claims redelivered: anchor=${JSON.stringify(pOld)} other=${JSON.stringify(qOld)}`,
      );
      assert.equal(status(qFresh), "received");
      if (shape.otherRoute === "claude") {
        assert.equal(otherSends(h).length - mark.other, 0, "the other project's Claude route was stopped: its source fell to the ordinary path");
        await eventually(async () => (await receiptRows(h)).some(([source, state]) => source === "om_q2" && state === "sent"), 180000);
      } else {
        assert.equal(h.model.requests.length - mark.requests, 0);
        assert.ok(otherSends(h).slice(mark.other).some((i) => /WORD-q2/.test(i.text)), "the other project's source reached neither a Claude route nor the ordinary path");
      }
      // Both old claims stay refused, by either shape.
      assert.ok([pOld, qOld].every(refusedStatus), "an old claim was not refused: " + JSON.stringify([pOld, qOld]));
      assert.equal(dmSends(h).length - mark.dm, 0, "the anchor project's old source took the ordinary path");
      assert.equal(panel?.code ?? null, shape.code);
      await h.close(back.instance);
      assert.deepEqual(
        (await h.claims()).map((c) => [c.project, c.messageId]),
        [...exit.claims.map((c) => [c.project, c.messageId]), ...(shape.otherRoute === "claude" ? [["q", "om_q2"]] : [])],
      );
      assert.deepEqual(await receiptRows(h), [
        ...exit.receipts,
        ...(shape.otherRoute === "claude" ? [["om_q2", "sent"]] : []),
      ]);
      t.diagnostic("diagnostics: " + JSON.stringify(h.diagnostics));
    },
  );

// ---------------------------------------------------------------------------
// The rollback target's ledger path, with Core's records present: a path that
// is not the fixed file, or cannot be read as one, must never let the anchor
// project's private sources take the ordinary path or reach a model; the
// other project serves; the path is not written. What the panel and the log
// say is recorded with each case.
// Since 42b3392 (claudeLedgerGuarded in src/main.mjs) Core's record is read
// before the ledger path's existence: a missing ledger fences every private
// source of the record-named project; before it, the anchor chat alone.
const recordBeforePath = (await readFile(new URL("../src/main.mjs", import.meta.url), "utf8")).includes("claudeLedgerGuarded");
const variants = {
  "missing (nothing at the path)": Object.assign(
    async (file) => {
      await rm(file);
    },
    { fence: recordBeforePath ? "record" : "anchor" },
  ),
  // fence: which private sources of the anchor project the rollback target
  // keeps off the ordinary path — the record alone (every private source of a
  // record-named project, when a reader may not open the path), or the
  // anchor chat alone (an absent path leaves no record-only reader at all).
  "replaced by a byte-identical copy": Object.assign(
    async (file) => {
      await copyFile(file, file + ".copy");
      await rename(file + ".copy", file);
    },
    { fence: "record" },
  ),
  // damage: the same file Core fixed, no longer holding a ledger (the
  // coordinator's G2 narrow fix names it claude_handover_ledger_damaged; before
  // it, the composition's read-write constructor failed the whole activation
  // with a plain error or initialised the emptied file). A damaged file opens
  // no reader, so nothing is known claim by claim: fence "record" — every
  // private source of the anchor project stays off the ordinary path, the
  // other projects serve. inPlace: the original bytes can be put back into the
  // same inode, and a source answered before must stay a duplicate afterwards.
  "unreadable (mode 000, same file)": Object.assign(
    async (file) => {
      await chmod(file, 0o000);
    },
    { damage: true, inPlace: true, fence: "record" },
  ),
  "emptied in place (same file, zero bytes)": Object.assign(
    async (file) => {
      await writeFile(file, "");
    },
    { damage: true, inPlace: true, fence: "record" },
  ),
  "not a database (same file, garbage bytes)": Object.assign(
    async (file) => {
      await writeFile(file, Buffer.alloc(8192, 0x5a));
    },
    { damage: true, inPlace: true, fence: "record" },
  ),
  "truncated in place (same file, its first 8192 bytes)": Object.assign(
    async (file) => {
      const bytes = await readFile(file);
      await writeFile(file, bytes.subarray(0, 8192));
    },
    { damage: true, inPlace: true, fence: "record" },
  ),
  "a directory at the path": Object.assign(
    async (file) => {
      await rename(file, file + ".kept");
      await mkdir(file);
    },
    { fence: "record" },
  ),
};
const typedLedgerRefusals = ["claude_handover_ledger_replaced", "claude_handover_ledger_blocked", "claude_handover_ledger_untrusted", "claude_handover_ledger_unconfirmed", "claude_handover_ledger_pending", "claude_handover_ledger_damaged"];

for (const [shapeName, shape] of Object.entries(rollbackShapes))
  for (const [name, mutate] of Object.entries(variants))
    test(
      `the fixed ledger path ${name}, Core's records present, the candidate lineage's rollback target (${shapeName}): the anchor project's private sources stay off the ordinary path and never reach a model, the other project serves, the path is not written`,
      options,
      async (t) => {
        const h = await site(t);
        const first = await h.activate(candidate);
        await h.sentTurn("om_u1", "WORD-u1");
        await h.close(first);
        const original = await readFile(h.file);
        await mutate(h.file);
        // An unreadable file is described, not read; an absent path is named.
        const pathState = async () => {
          let shape;
          try {
            shape = await stat(h.file, { bigint: true });
          } catch (error) {
            return "absent:" + error.code;
          }
          const base = { ino: String(shape.ino), size: Number(shape.size), mode: Number(shape.mode) % 512, directory: shape.isDirectory() };
          if (base.directory) return base;
          return {
            ...base,
            bytes: await readFile(h.file).then(
              (b) => createHash("sha256").update(b).digest("hex"),
              (e) => "unreadable:" + e.code,
            ),
          };
        };
        const mutated = await pathState();
        const result = await h.attempt(candidate, shape.overrides);
        const panel = result.opened ? (await h.snapshot()).ownerPilotClaudeRouting ?? null : null;
        const statuses = {};
        const mark = { dm: dmSends(h).length, other: otherSends(h).length };
        if (result.opened) {
          const settled = async (...args) => {
            try {
              return await h.receive(...args);
            } catch (error) {
              return { rejected: error?.code ?? String(error?.message ?? error) };
            }
          };
          statuses.old = await settled("om_u1", "Remember WORD-u1. Reply OK.", { eventId: "evt_u1-again" });
          await sleep(1500);
          statuses.fresh = await settled("om_u2", "Remember WORD-u2. Reply OK.", { eventId: "evt_u2" });
          await sleep(1500);
          statuses.otherChat = await settled("om_u3", "another chat of the anchor project", { chat: "oc_other" });
          statuses.other = await settled("om_q2", "hello other", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
          await eventually(() => otherSends(h).length > mark.other, 30000).catch(() => {});
        }
        const after = await pathState();
        t.diagnostic(
          `${shapeName}, ${name}: opened=${result.opened} code=${result.code} message=${result.message}` +
            ` panel=${JSON.stringify(panel)}`,
        );
        t.diagnostic(
          `${shapeName}, ${name}: statuses=${JSON.stringify(statuses)}` +
            ` new terminal sends=${JSON.stringify(brief(h.privateInputs.slice(mark.dm + mark.other)))}` +
            ` model requests=${h.model.requests.length} (1 before) outbound=${h.outbound.length} (1 before)`,
        );
        t.diagnostic(`${shapeName}, ${name}: path ${JSON.stringify(mutated)} -> ${JSON.stringify(after)}`);
        t.diagnostic(`${shapeName}, ${name}: diagnostics=${JSON.stringify(h.diagnostics)}`);
        if (result.opened) await h.close(result.instance);
        const gaps = [];
        if (!result.opened) gaps.push("the plugin activation failed instead of isolating the Claude route: " + result.message);
        else {
          for (const key of ["old", "fresh"])
            if (status(statuses[key]) !== "ignored") gaps.push(`the anchor chat's ${key} source: ${JSON.stringify(statuses[key])}`);
          if (dmSends(h).slice(mark.dm).some((i) => /WORD-u[12]/.test(i.text))) gaps.push("the anchor project's private source took the ordinary path");
          if (h.model.requests.length !== 1) gaps.push(`the anchor project's private source ran a Claude turn (model requests ${h.model.requests.length}, 1 before)`);
          if (!otherSends(h).slice(mark.other).some((i) => /"text":"hello other"/.test(i.text))) gaps.push("the other project's private source did not take the ordinary path");
          if (!(panel?.projectId === "p" && panel.status === "suspended" && panel.fenced === true)) gaps.push("panel shows no suspended fenced anchor project: " + JSON.stringify(panel));
          // The same file no longer holding a ledger: the typed refusal of the
          // narrow fix; anything else at the path: the identity refusal.
          const expectedCode = mutate.damage ? (shape.damageCode ?? shape.isolatedCode) : shape.isolatedCode;
          if (panel?.code !== expectedCode) gaps.push(`panel code ${JSON.stringify(panel?.code)} (typed ledger refusal: ${typedLedgerRefusals.includes(panel?.code)}), ${expectedCode} expected`);
          // Another private chat of the anchor project: ordinary unless the
          // fence stands on the record alone (the variant's `fence`).
          const otherChatExpected = mutate.fence === "record" ? "ignored" : "received";
          if (status(statuses.otherChat) !== otherChatExpected)
            gaps.push(`another chat of the anchor project: ${JSON.stringify(statuses.otherChat)}, ${otherChatExpected} expected`);
        }
        if (JSON.stringify(after) !== JSON.stringify(mutated)) gaps.push(`the path was modified: ${JSON.stringify({ mutated, after })}`);
        assert.deepEqual(gaps, [], `${shapeName}, ${name}:\n  ` + gaps.join("\n  "));
        if (result.opened && mutate.inPlace) {
          // The original bytes back in the same inode: the file Core fixed
          // holds the ledger again, the route trusts it, and a source answered
          // before the damage is still a duplicate — never served again; the
          // other project serves as before.
          await h.close(result.instance);
          await chmod(h.file, 0o600);
          await writeFile(h.file, original);
          const again = await h.attempt(candidate, shape.overrides);
          assert.equal(again.opened, true, again.message);
          const restored = (await h.snapshot()).ownerPilotClaudeRouting ?? null;
          const mark = { dm: dmSends(h).length, other: otherSends(h).length, requests: h.model.requests.length };
          const old = await h.receive("om_u1", "Remember WORD-u1. Reply OK.", { eventId: "evt_u1-restored" });
          const fresh = await h.receive("om_q3", "hello other again", { chat: "oc_other", app: "cli_other", actor: "ou_other" });
          await sleep(1500);
          await eventually(() => otherSends(h).length > mark.other, 30000).catch(() => {});
          t.diagnostic(
            `${shapeName}, ${name}: restored in place — panel=${JSON.stringify(restored)}` +
              ` old=${JSON.stringify(old)} other new=${JSON.stringify(fresh)}` +
              ` dm-terminal sends=${dmSends(h).length - mark.dm} model requests=${h.model.requests.length - mark.requests}`,
          );
          assert.ok(refusedStatus(old), `after the restore the answered source was served again: ${JSON.stringify(old)}`);
          assert.equal(dmSends(h).length - mark.dm, 0, "after the restore the anchor project's old source took the ordinary path");
          assert.equal(h.model.requests.length - mark.requests, 0, "after the restore a Claude turn ran for an old source");
          assert.equal(status(fresh), "received", "after the restore the other project did not serve");
          await h.close(again.instance);
        }
      },
    );

// (a) with (b): Core's records present, the selection names the anchor
// project and the other project's own route, and the ledger is gone. The
// record-named project is asserted; the other project's already-answered
// source must stay refused too (R3) — red on 33bbd2e, where Core's record
// names no binding of that project and the missing ledger leaves no
// record-only reader, so it is served again on the ordinary path.
for (const [shapeName, shape] of Object.entries(rollbackShapes))
  for (const name of ["missing (nothing at the path)", "replaced by a byte-identical copy"])
    test(
      `(a)+(b) the ledger ${name}, Core's records present, the selection naming the anchor project and the other project's own route, the candidate lineage's rollback target (${shapeName}): the record-named project is fenced on the record alone; the other project's already-answered source must stay refused (R3)`,
      options,
      async (t) => {
        const h = await site(t, { routes: ["p", "q"] });
        const first = await h.activate(candidate);
        await h.sentTurn("om_p1", "WORD-p1");
        assert.equal(
          status(await h.receive("om_q1", "Remember WORD-q1. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other" })),
          "received",
        );
        await eventually(async () => (await receiptRows(h)).some(([source, state]) => source === "om_q1" && state === "sent"), 180000);
        await h.close(first);
        const fixed = await h.identity();
        await variants[name](h.file);
        const result = await h.attempt(candidate, shape.overrides);
        assert.equal(result.opened, true, result.message);
        const panel = (await h.snapshot()).ownerPilotClaudeRouting ?? null;
        const mark = { dm: dmSends(h).length, other: otherSends(h).length, requests: h.model.requests.length };
        const pOld = await h.receive("om_p1", "Remember WORD-p1. Reply OK.", { eventId: "evt_p1-again" });
        const pFresh = await h.receive("om_p2", "Remember WORD-p2. Reply OK.", { eventId: "evt_p2" });
        const qOld = await h.receive("om_q1", "Remember WORD-q1. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other", eventId: "evt_q1-again" });
        const qFresh = await h.receive("om_q2", "Remember WORD-q2. Reply OK.", { chat: "oc_other", app: "cli_other", actor: "ou_other", eventId: "evt_q2" });
        await sleep(2000);
        await eventually(() => otherSends(h).length > mark.other, 30000).catch(() => {});
        const ordinary = otherSends(h).slice(mark.other);
        const qOldOrdinary = ordinary.filter((i) => /WORD-q1/.test(i.text)).length;
        const qFreshOrdinary = ordinary.filter((i) => /WORD-q2/.test(i.text)).length;
        t.diagnostic(
          `${shapeName}, ${name}: panel=${JSON.stringify(panel)}` +
            ` anchor old=${JSON.stringify(pOld)} anchor new=${JSON.stringify(pFresh)}` +
            ` other old=${JSON.stringify(qOld)} (ordinary-path sends ${qOldOrdinary}) other new=${JSON.stringify(qFresh)} (ordinary-path sends ${qFreshOrdinary})` +
            ` new model requests=${h.model.requests.length - mark.requests} new dm-terminal sends=${dmSends(h).length - mark.dm}`,
        );
        t.diagnostic(`${shapeName}, ${name}: diagnostics=${JSON.stringify(h.diagnostics)}`);
        // The record-named project: fenced on the record alone, no model, the
        // panel names it.
        assert.ok([pOld, pFresh].every(refusedStatus), "the anchor project's source was not refused: " + JSON.stringify([pOld, pFresh]));
        assert.equal(dmSends(h).length - mark.dm, 0);
        assert.equal(h.model.requests.length - mark.requests, 0, "a Claude turn ran without the fixed ledger");
        assert.ok(panel?.projectId === "p" && panel.status === "suspended" && panel.fenced === true, JSON.stringify(panel));
        assert.equal(panel.code, shape.isolatedCode);
        // The other project's route is not composed without the fixed ledger;
        // its sources continue on the ordinary path.
        assert.equal(status(qFresh), "received");
        assert.equal(qFreshOrdinary, 1);
        // Nothing was created at an absent path; a replaced ledger stays the
        // file Core never fixed.
        if (name.startsWith("missing")) assert.equal(await h.identity(), null, "a ledger was created at the absent path");
        else assert.notEqual(await h.identity(), fixed);
        // R3 (the coordinator's ruling on the cross boundary, relayed by the
        // integration line): a source that was once claimed must never fall to
        // the ordinary path after the ledger is lost — the other project's
        // already-answered source included. Red on 33bbd2e: it is served again.
        assert.ok(
          refusedStatus(qOld) && qOldOrdinary === 0,
          `R3: with the ledger ${name}, the other project's already-answered source om_q1 WAS SERVED AGAIN on the ordinary path ` +
            `(${qOldOrdinary} terminal input, status ${JSON.stringify(status(qOld))}); panel=${JSON.stringify(panel)}`,
        );
        await h.close(result.instance);
      },
    );
