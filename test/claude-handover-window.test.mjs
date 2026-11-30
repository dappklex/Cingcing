// The handover's wait window at the WS level: the packaged atomic entry
// (createAtomicPlugin from a bundle built like the release pair), the real
// Claude Code 2.1.81 CLI against the isolated loopback model and the isolated
// Feishu stand-in (a Worker per connection, real ingress descriptor, real
// callback acknowledgement path). While a trusted decision holds the target's
// boundary, the owner's sources arriving over the transport wait there — the
// first at the boundary, the further ones behind it in the transport's single
// event lane per connection — with no acknowledgement, claim, turn or send,
// never the ordinary path, and resume exactly once through whichever route
// results. A transport disconnect during the hold resolves boundedly: the
// held copy never re-enters a terminated or replaced transport — the composed
// route records it as unserved (never a claim), so a redelivery on a healthy
// transport is its one service; without a route able to record it, its receipt
// is refused explicitly. The decision's own window is pinned by a queue hold the
// test owns (the Core write queue), released once the held sources are
// observed; the withdrawal's window needs no such hold (its drain waits for
// the route's own operation, here a gated send). The shutdown's own window
// (K1, K2) closes the plugin while the boundary is held: the handler refuses
// with the typed cleanup refusal, the held copy is refused explicitly, nothing
// is claimed, turned or sent, the close resolves without a deadline, and the
// next activation completes the path (a decision again, or the record in
// effect with its redelivered copy served, then the withdrawal and a new
// decision).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { createProject } from "../src/core.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const release = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: "import { createRequire as _require } from 'node:module';import {fileURLToPath as _path} from 'node:url';import {dirname as _dir} from 'node:path';const require=_require(import.meta.url),__filename=_path(import.meta.url),__dirname=_dir(__filename);",
  },
};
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
const skip = claudeExecutable ? false : "Claude Code 2.1.81 is not installed";
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";

// The release pair's own bundling (scripts/release/bundle-owner-pair.mjs):
// the route and its Context worker stay runtime imports beside main.mjs.
let packageDir;
const packaged = (async () => {
  packageDir = await realpath(
    await mkdtemp(join(tmpdir(), "claude-handover-window-package-")),
  );
  for (const [name, entryPoint] of [
    ["managed-claude-routing.mjs", "src/managed-claude-routing.mjs"],
    ["context-worker.mjs", "src/context-worker.mjs"],
  ])
    await build({
      ...release,
      target: "node24",
      entryPoints: [entryPoint],
      outfile: join(packageDir, name),
    });
  const entry = join(packageDir, "main.mjs");
  await build({
    ...release,
    outfile: entry,
    stdin: {
      resolveDir: root,
      contents: `
      export { activatePlugin, createAtomicPlugin, createIsolatedFeishuAdapter } from "./src/main.mjs";
      export { createOwnerDomainResolver } from "./src/plugin-owner-domain.mjs";
      export { createCredentialBootstrapIssuer } from "./src/credential-bootstrap.mjs";
    `,
    },
  });
  const text = await readFile(entry, "utf8");
  assert.match(text, /runtime\.holdClaudeTarget\(projectId\)/);
  // The boundary's release path carries the terminated-transport branch.
  assert.match(text, /\.unserved\([\w$]+, [\w$]+, "transport_terminated"\)/);
  assert.doesNotMatch(text, /Claude private-chat bindings required/);
  return pathToFileURL(entry).href;
})();
after(async () => {
  if (packageDir) await rm(packageDir, { recursive: true, force: true });
});

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const outcome = (promise) =>
  promise.then(
    () => "ok",
    (error) => error?.code ?? error?.message,
  );

// The immutable pilot anchor of the fixture project and the activation a
// formally closed pilot leaves in Core, exactly as in
// test/owner-pilot-claude-handover-entry.test.mjs.
const anchor = Object.freeze({
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "FAKE-APP",
  ownerId: "FAKE-OWNER",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
const settledPilot = (workspace) => ({
  activationId: "op_1",
  approvalId: ownerPilotApprovalId,
  approvalRevision: 1,
  scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  actorId: "FAKE-OWNER",
  endpoint: {
    endpointId: "FAKE-APP",
    appId: "FAKE-APP",
    brand: "feishu",
    ownerId: "FAKE-OWNER",
  },
  targetId: "owner",
  bindingRevision: 0,
  workspaceRealpath: workspace,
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
});
const proposal = (executable, endpoint) => ({
  projects: [
    {
      projectId: "p",
      ownerId: "FAKE-OWNER",
      appId: "FAKE-APP",
      chatId: "oc_dm",
      handoff: {
        version: 1,
        anchorDigest: handoverDigest(anchor),
        activationsDigest: handoverDigest([history]),
      },
    },
  ],
  profile: {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract,
    endpoint,
  },
});
let history;

// Feishu frames. A redelivery is the same frame again (same message_id). The
// route serves a handoff binding's source only when its creation time is at
// or after the decision (notBefore), keeps a sealed-time or undated source
// out for good; the stand-in declares every step before the decision exists,
// so a fresh source carries a creation time ahead of it.
const source = (messageId, text, { createdAt } = {}) => ({
  event_id: "evt_" + messageId,
  sender: {
    sender_type: "user",
    sender_id: { open_id: "FAKE-OWNER" },
  },
  message: {
    message_id: messageId,
    chat_id: "oc_dm",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
    ...(createdAt !== undefined && { create_time: String(createdAt) }),
  },
});
const fresh = () => Date.now() + 60_000;
const other = (messageId, text) => ({
  event_id: "evt_" + messageId,
  sender: {
    sender_type: "user",
    sender_id: { open_id: "FAKE-OWNER-Q" },
  },
  message: {
    message_id: messageId,
    chat_id: "oc_other",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});

async function open(t, { periodic } = {}) {
  const entry = await packaged;
  const real = await import(entry);
  const base = await realpath(
    await mkdtemp(join(tmpdir(), "claude-handover-window-")),
  );
  const modelAt = [];
  // A gated model keeps a turn in flight: the request arrived, no reply
  // leaves until the test opens the gate.
  let modelGate = null;
  const model = await localModel(async (body) => {
    modelAt.push(Date.now());
    if (modelGate) await modelGate.promise;
    const wire = JSON.stringify(body.messages);
    return {
      type: "text",
      text:
        (wire.includes("Return the remembered word") ? "recalled " : "stored ") +
        (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none"),
    };
  });
  const outbound = [],
    legacy = [],
    arrivals = [],
    plans = [],
    sends = [],
    diagnostics = [];
  let live = null,
    restGate = null,
    restFailures = 0,
    modelClosed = false,
    // The delivery rows read synchronously when a callback settles (set once
    // the ledger's location is known).
    receiptsNow = () => [];
  const closeModel = async () => {
    if (modelClosed) return;
    modelClosed = true;
    await model.close();
  };
  // The ingress descriptor is observed as each source reaches it: the
  // boundary's state at that moment is recorded with the source, and the
  // delivery rows are read when its callback settles.
  const composition = {
    ...real,
    createIsolatedFeishuAdapter(config) {
      const original = config.callbacks.onMessage;
      return real.createIsolatedFeishuAdapter({
        ...config,
        callbacks: {
          onMessage(event) {
            const runtime = live?.runtime;
            const projectId = config.appId === "FAKE-APP" ? "p" : "q";
            const arrival = {
              projectId,
              messageId: event.messageId,
              at: Date.now(),
              held: runtime?.claudeTargetHeld(projectId) ?? null,
            };
            arrivals.push(arrival);
            const settled = original(event);
            Promise.resolve(settled).then(
              (result) => {
                arrival.settledAt = Date.now();
                arrival.status = result?.status;
                arrival.receipts = receiptsNow();
                arrival.legacy = legacy.length;
                arrival.requests = modelAt.length;
              },
              (error) => {
                arrival.settledAt = Date.now();
                arrival.error = error?.code ?? String(error?.message);
                // A typed refusal carries what caused it (the ledger's own
                // error, for one): kept with the source, for the tests.
                arrival.cause = error?.cause?.message;
              },
            );
            return settled;
          },
          onHealth: config.callbacks.onHealth,
          onError: config.callbacks.onError,
        },
      });
    },
  };
  if (periodic) {
    // The runtime's periodic transport check (30 s) is the recovery path
    // after a terminal fault; the test invokes it when it chooses.
    const setInterval = globalThis.setInterval;
    t.mock.method(globalThis, "setInterval", (fn, delay, ...args) => {
      if (delay === 30_000) periodic(fn);
      return setInterval(fn, delay, ...args);
    });
  }
  const f = await fixture(t, {
    base,
    composition,
    wsFixture(index) {
      const plan = plans[index - 1];
      assert.ok(plan, "connection plan " + index);
      return {
        gate: plan.gate.buffer,
        rawSteps: plan.steps,
        scenario: plan.scenario ?? "normal",
      };
    },
    onRestClient(client) {
      client.im.message.create = async (request) => {
        const send = { at: Date.now(), request };
        sends.push(send);
        // A failed send is a transport error after the request left: the
        // route cannot know whether Feishu got it.
        if (restFailures > 0) {
          restFailures--;
          send.failed = Date.now();
          throw Object.assign(new Error("FEISHU_SEND_FAILED"), {
            code: "TRANSPORT_ERROR",
          });
        }
        // A gated send keeps the route's operation in flight.
        if (restGate) await restGate.promise;
        send.done = Date.now();
        return { code: 0, data: { message_id: "om_out" + sends.length } };
      };
    },
  });
  t.after(closeModel);
  // The handlers' own diagnostics (a withdrawal's settlement or refusal) are
  // captured from the harness on; the original console.error returns with the
  // test.
  const originalError = console.error;
  console.error = (...args) => {
    diagnostics.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });
  // Every path here must settle its own rejections (a detached finally would
  // surface as an unhandled one); each test closes with none recorded.
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    assert.deepEqual(unhandled.map(String), [], "unhandled rejections");
  });
  const seed = await f.seed();
  const otherWorkspace = join(base, "workspace-q");
  await mkdir(otherWorkspace);
  await seed.transact((s) => {
    s.projects.push(
      createProject({
        id: "q",
        name: "Other",
        workspacePath: otherWorkspace,
        worktreeId: "wq",
        terminalHandle: "tq",
        appId: "FAKE-APP-Q",
        ownerId: "FAKE-OWNER-Q",
        bootstrapStatus: "delivered",
        introductionEstablished: true,
      }),
    );
  });
  f.values.set("app:q", "FAKE-APP-Q-SECRET");
  f.values.set("token:q", "c".repeat(64));
  history = settledPilot(join(base, "workspace"));
  const file = join(f.domain.actualRoot, "state.json");
  await writeFile(
    file,
    JSON.stringify({
      ...JSON.parse(await readFile(file, "utf8")),
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: { version: 1, activations: [history] },
    }),
    { mode: 0o600 },
  );
  const plan = (steps, scenario) => {
    const p = {
      gate: new Int32Array(new SharedArrayBuffer(64)),
      steps,
      scenario,
    };
    plans.push(p);
    return p;
  };
  const ledgerFile = join(f.domain.actualRoot, "managed-claude.sqlite");
  const receiptRows = (rows) =>
    rows(
      `SELECT o.seq, y.state, y.attempted_at AS attemptedAt, y.external_message_id AS externalId, y.attempt_id AS attemptId
       FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id ORDER BY o.seq`,
    );
  // An unreadable ledger (a directory or a foreign file at its path) has no
  // rows to read: these readers are no probe of it. Neither has a file that
  // opens as an empty database (a ledger emptied in place): it has no tables.
  const openLedger = () => {
    if (!existsSync(ledgerFile)) return null;
    try {
      const db = new DatabaseSync(ledgerFile, { readOnly: true });
      db.prepare("SELECT 1").get();
      const ledger = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_deliveries'")
        .get();
      if (!ledger) {
        db.close();
        return null;
      }
      return db;
    } catch {
      return null;
    }
  };
  const emptyLedger = {
    claims: [],
    sessions: 0,
    turns: [],
    launches: [],
    receipts: [],
    fenced: [],
    unserved: [],
    dispatches: [],
  };
  receiptsNow = () => {
    const db = openLedger();
    if (!db) return [];
    try {
      return receiptRows((sql) => db.prepare(sql).all().map((r) => ({ ...r })));
    } finally {
      db.close();
    }
  };
  const ledger = async () => {
    const db = openLedger();
    if (!db) return emptyLedger;
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    try {
      return {
        claims: rows(
          "SELECT message_id AS messageId, claimed_at AS claimedAt FROM claude_dm_sources ORDER BY claimed_at",
        ),
        sessions: rows("SELECT count(*) AS n FROM owned_sessions")[0].n,
        turns: rows(
          "SELECT status, input_seq AS seq FROM managed_turns ORDER BY input_seq",
        ),
        launches: rows("SELECT state FROM managed_launches ORDER BY id").map(
          (r) => r.state,
        ),
        receipts: receiptRows(rows),
        fenced: rows(
          "SELECT message_id AS messageId, reason FROM claude_fenced_sources ORDER BY fenced_at, message_id",
        ),
        // The physical form of the route's unserved count: a terminated
        // transport's record that no claim has settled since.
        unserved: rows(
          `SELECT f.message_id AS messageId FROM claude_fenced_sources f
           WHERE f.reason='transport_terminated'
             AND NOT EXISTS (SELECT 1 FROM claude_dm_sources s
                             WHERE s.project=f.project AND s.message_id=f.message_id)`,
        ).map((r) => r.messageId),
        // Every dispatch of the route's sources: whether it launched, and the
        // code it was refused with (a source queued behind a cut-off turn is
        // refused before any launch).
        dispatches: rows(
          "SELECT source_key AS sourceKey, launch, session, code FROM managed_dispatches ORDER BY source_key",
        ),
      };
    } finally {
      db.close();
    }
  };
  const h = {
    f,
    arrivals,
    sends,
    outbound,
    legacy,
    modelAt,
    get applied() {
      return legacy.filter((l) => /"text":"/.test(l.text));
    },
    get requests() {
      return model.requests.length;
    },
    plan,
    ledger,
    gateRest() {
      restGate = deferred();
      return restGate;
    },
    openRest() {
      restGate?.resolve();
    },
    // The next n transport sends fail after the request left.
    failRest(n = 1) {
      restFailures += n;
    },
    gateModel() {
      modelGate = deferred();
      return modelGate;
    },
    openModel() {
      modelGate?.resolve();
    },
    // What a withdrawal settled as never answered, beside the turn's own
    // status: the physical form of the snapshot's abandoned count.
    settled: async () => {
      const db = openLedger();
      if (!db) return [];
      try {
        return db
          .prepare(
            `SELECT w.kind, w.source_key AS sourceKey, t.status AS turnStatus, t.uncertain_reason AS reason
             FROM claude_withdrawn_turns w LEFT JOIN managed_turns t ON t.id=w.turn_id
             ORDER BY w.settled_at, w.source_key`,
          )
          .all()
          .map((r) => ({ ...r }));
      } finally {
        db.close();
      }
    },
    diagnostics,
    release(gate) {
      Atomics.add(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    acked: (gate, n, timeout = 120000) =>
      eventually(
        () => Atomics.load(gate, 4) >= n,
        n + " acknowledgement(s)",
        timeout,
      ),
    sent: (gate, n) =>
      eventually(() => Atomics.load(gate, 6) >= n, n + " frame(s) sent"),
    persisted: async () =>
      JSON.parse(await readFile(file, "utf8")).ownerPilotClaudeHandover,
    // Core's record of the Claude ledger's identity (③), as the next process
    // reads it.
    coreRecord: async () =>
      JSON.parse(await readFile(file, "utf8")).claudeLedger,
    async activate({
      executable = claudeExecutable,
      p = [],
      q = [],
      scenario,
    } = {}) {
      const pp = plan(p, scenario),
        qq = plan(q);
      const before = f.callbacks.length;
      const plugin = composition.createAtomicPlugin(
        f.host,
        {
          ...f.config,
          assertOwnerPilotSiteCurrent() {},
          ownerPilotStartupInputs: {
            sourceCommit: launch.buildSourceCommit,
            stableAdministratorInputs: true,
            independentConfigServer: "absent",
          },
          managedClaudeRouting: proposal(executable, model.endpoint),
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
      const instance = await plugin.ready;
      await instance.recovery;
      live = instance;
      await eventually(() => f.callbacks.length >= before + 2, "both connections");
      assert.equal(f.callbacks[before].appId, "FAKE-APP");
      assert.equal(f.callbacks[before + 1].appId, "FAKE-APP-Q");
      const call = (name, input = { projectId: "p" }) =>
        f.handlers.get(name)(input);
      return {
        plugin,
        instance,
        runtime: instance.runtime,
        p: pp.gate,
        q: qq.gate,
        decide: (input) => call("decide-owner-pilot-claude-handover", input),
        withdraw: (input) => call("withdraw-owner-pilot-claude-handover", input),
        snapshot: () => call("snapshot"),
      };
    },
    async close() {
      // Also on a failure: a gated model must answer, or the route's drain —
      // and with it the plugin's close — waits for the turn's own timeout.
      modelGate?.resolve();
      await f.handle?.close();
      await closeModel();
    },
  };
  return h;
}

// Pins the decision at its persistent write: the test's own transaction holds
// the store's write queue (it changes nothing) until released. The boundary
// is already held when the decision's synchronous prefix returns; only the
// target's sources wait on the boundary itself.
const holdQueue = (instance) => {
  const gate = deferred();
  const blocking = instance.store.transact(async (draft) => {
    await gate.promise;
    return draft;
  });
  const held = { blocking, released: false };
  held.release = () => {
    if (held.released) return;
    held.released = true;
    gate.resolve();
  };
  return held;
};

const status = (projectId) => (a) =>
  a.runtime.project(projectId).connectionStatus;

test(
  "the decision's wait window: sources arriving while the target is held get no acknowledgement, claim, turn or send and never the ordinary path; released, each resumes exactly once through the composed route (a duplicate stays a duplicate, a sealed-time source stays out); another project is admitted meanwhile; a crossing decision is busy and a withdrawal is refused",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const m1 = source("om_w1", "Remember WORD-w1. Reply OK.", { createdAt: fresh() });
    const m2 = source("om_w2", "Return the remembered word", { createdAt: fresh() });
    const sealedTime = source("om_old", "Remember WORD-old. Reply OK.", {
      createdAt: Date.now() - 60_000,
    });
    const undated = source("om_undated", "Remember WORD-undated. Reply OK.");
    const a = await h.activate({
      p: [m1, m2, m1, sealedTime, undated],
      q: [other("om_other1", "ordinary private request om_other1")],
    });
    let queue;
    try {
      queue = holdQueue(a.instance);
      const deciding = a.decide();
      // Synchronously: the boundary is held and nothing is persisted yet.
      assert.equal(a.runtime.claudeTargetHeld("p"), true);
      assert.equal(a.runtime.claudeTargetHeld("q"), false);
      assert.equal(await h.persisted(), undefined);
      // The stand-in consumes one step per release (it dispatches the latest
      // counter value only), so each step is released once the worker has sent
      // the previous one. The transport host has a single event lane per
      // connection: the first source is entered and parks at the boundary; the
      // other four are sent by the worker and queue behind it in the host,
      // unacknowledged, until the first settles. (Another project has its own
      // connection and lane.)
      for (let step = 0; step < 5; step++) {
        h.release(a.p);
        await h.sent(a.p, step + 1);
      }
      h.release(a.q);
      await eventually(() => h.arrivals.length >= 2, "the first source and the other project's at the ingress descriptor");
      const [w1, other1] = h.arrivals;
      assert.deepEqual([w1.projectId, w1.messageId, w1.held], ["p", "om_w1", true]);
      assert.deepEqual([other1.projectId, other1.held], ["q", false]);
      // Held: nothing settles for the target (no early acknowledgement), and
      // nothing of it reaches a claim, a turn, a send or the ordinary path.
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(Atomics.load(a.p, 6), 5);
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(h.arrivals.length, 2);
      assert.equal(h.arrivals.every((x) => x.settledAt === undefined), true);
      assert.deepEqual(h.applied, []);
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 0);
      assert.deepEqual((await h.ledger()).claims, []);
      // Crossings: a second decision is refused as busy; the withdrawal is an
      // ordinary refusal (nothing in effect yet); the record stays unwritten.
      await assert.rejects(a.decide(), { code: "claude_handover_busy" });
      await assert.rejects(a.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
      assert.equal(await h.persisted(), undefined);
      // Release: the record persists, the route composes in this instance,
      // and the sources resume through it one by one as the lane frees.
      queue.release();
      const entry = await deciding;
      const { routing, ...decision } = entry;
      assert.deepEqual(routing, { status: "composed" });
      assert.equal(await h.persisted().then((r) => r.handovers.length), 1);
      await h.acked(a.p, 5);
      await h.acked(a.q, 1);
      const pArrivals = h.arrivals.filter((x) => x.projectId === "p");
      assert.deepEqual(
        pArrivals.map((x) => [x.messageId, x.held, x.status ?? x.error]),
        [
          ["om_w1", true, "received"],
          ["om_w2", false, "received"],
          ["om_w1", false, "duplicate"],
          ["om_old", false, "ignored"],
          ["om_undated", false, "ignored"],
        ],
      );
      assert.deepEqual([other1.projectId, other1.status ?? other1.error], ["q", "received"]);
      // Exactly two turns, two receipts, two sends; one claim per source. The
      // acknowledgements settled on the durable receipts — the turns they
      // authorized run in the background, so the outcomes are awaited here.
      const live = await h.ledger();
      assert.deepEqual(live.claims.map((x) => x.messageId), ["om_w1", "om_w2"]);
      await eventually(
        async () => {
          const done = (await h.ledger()).turns.filter((x) => x.status === "completed");
          return done.length === 2 && h.requests === 2 && h.sends.length === 2;
        },
        "both background turns' model round trip and send",
        120000,
      );
      const settledLedger = await h.ledger();
      assert.deepEqual(settledLedger.turns.map((x) => x.status), ["completed", "completed"]);
      assert.deepEqual(settledLedger.receipts.map((r) => [r.seq, r.state, r.externalId]), [
        [1, "sent", "om_out1"],
        [2, "sent", "om_out2"],
      ]);
      assert.deepEqual(settledLedger.receipts.map((r) => r.attemptId), h.sends.map((s) => s.request.data.uuid));
      assert.deepEqual(settledLedger.fenced.map((x) => [x.messageId, x.reason]), [
        ["om_old", "before_handover"],
        ["om_undated", "missing_time"],
      ]);
      assert.equal(h.requests, 2);
      assert.equal(h.sends.length, 2);
      assert.equal(JSON.parse(h.sends[0].request.data.content).text, "stored WORD-w1\n\n【IDLE】");
      assert.equal(JSON.parse(h.sends[1].request.data.content).text, "recalled WORD-w1\n\n【IDLE】");
      // The other project was served by the ordinary path with its terminal.
      assert.equal(h.applied.length, 1);
      assert.equal(h.applied[0].terminal, "tq");
      assert.match(h.applied[0].text, /"text":"ordinary private request om_other1"/);
      // The order of the first source's observables under the durable
      // receipt: the claim, then the callback's settlement — the turn is a
      // consequence, not a precondition — and only then the background
      // turn's model request, transport send (entered, returned) and the
      // delivery row's receipt.
      const [claim] = live.claims;
      const [send] = h.sends;
      assert.ok(claim.claimedAt <= w1.settledAt, [claim, w1.settledAt]);
      assert.ok(w1.settledAt <= h.modelAt[0], [w1.settledAt, h.modelAt]);
      assert.ok(h.modelAt[0] <= send.at && send.at <= send.done, [h.modelAt, send]);
      // The settle-time snapshot predates the delivery rows by design: the
      // callback settled while its turn was still in flight.
      assert.deepEqual(w1.receipts, []);
      // The lane: the next source enters the descriptor only once the first
      // callback settled; each later one after its predecessor.
      const [, w2, again, sealed, untimed] = pArrivals;
      assert.ok(w1.settledAt <= w2.at, [w1.settledAt, w2.at]);
      for (const [before, after] of [
        [w2, again],
        [again, sealed],
        [sealed, untimed],
      ])
        assert.ok(before.settledAt <= after.at, [before.messageId, after.messageId]);
      // Every settle-time receipt snapshot is empty for the same reason —
      // no source's callback waits behind any turn's delivery rows. The
      // ledger above carries the only two deliveries there are.
      for (const arrival of [w2, again, sealed, untimed])
        assert.deepEqual(arrival.receipts, [], arrival.messageId);
      const snapshot = await a.snapshot();
      assert.deepEqual(snapshot.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      assert.equal(snapshot.ownerPilotStartAvailable, false);
    } finally {
      // Also on a failure: the decision's write must not stay pinned, or the
      // plugin's close would drain it forever.
      queue.release();
      await a.plugin.close();
      await h.close();
    }
  },
);

test(
  "the withdrawal's wait window: while the route drains a send in flight the target's new source waits and another project is served end to end; the held source then resumes on the path the withdrawal left, once; a decision crossing the withdrawal is its idempotent receipt",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const m1 = source("om_b1", "Remember WORD-b1. Reply OK.", { createdAt: fresh() });
    const m2 = source("om_b2", "Remember WORD-b2. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({
      p: [m1, m2],
      q: [other("om_q1", "ordinary private request om_q1"), other("om_q2", "ordinary private request om_q2")],
    });
    try {
      const decided = await a.decide();
      const { routing, ...entry } = decided;
      assert.deepEqual(routing, { status: "composed" });
      // The first turn's receipt is held at the transport send.
      const restGate = h.gateRest();
      h.release(a.p);
      await eventually(() => h.sends.length === 1, "the gated send", 120000);
      const withdrawing = a.withdraw();
      assert.equal(a.runtime.claudeTargetHeld("p"), true);
      // Another project, admitted and served end to end while p is held.
      h.release(a.q);
      await h.acked(a.q, 1);
      assert.equal(h.applied.length, 1);
      assert.equal(h.applied[0].terminal, "tq");
      const [b1, q1] = h.arrivals;
      assert.deepEqual([q1.projectId, q1.held, q1.status], ["q", false, "received"]);
      // The target's new source is sent by the worker: the first callback's
      // settlement — the durable receipt — already freed the connection's
      // event lane, so the new source enters the descriptor at once, and the
      // withdrawal holding the boundary behind it parks it there.
      h.release(a.p);
      await h.sent(a.p, 2);
      await eventually(() => h.arrivals.length === 3, "the new source at the descriptor");
      const b2 = h.arrivals[2];
      assert.deepEqual([b2.projectId, b2.messageId, b2.held], ["p", "om_b2", true]);
      assert.equal(b2.settledAt, undefined);
      // The first source's receipt is acknowledged; the parked copy is not.
      assert.equal(Atomics.load(a.p, 4), 1);
      assert.equal(b1.settledAt !== undefined, true);
      assert.equal(h.applied.length, 1);
      assert.equal((await h.ledger()).claims.map((x) => x.messageId).join(), "om_b1");
      // A decision crossing the withdrawal is the idempotent receipt of the
      // decision already in effect (its route is still composed): no boundary,
      // no record change.
      assert.deepEqual(await a.decide(), { ...entry, routing: { status: "composed" } });
      const record = (await h.persisted()).handovers;
      assert.equal(record.length, 1);
      assert.equal(record[0].decidedAt, entry.decidedAt);
      assert.equal(record[0].withdrawnAt, undefined);
      // The send completes: its receipt row lands. The first callback settled
      // on the durable receipt long before, and the new source stays parked
      // at the boundary the withdrawal holds.
      restGate.resolve();
      await h.acked(a.p, 1);
      assert.equal(b2.settledAt, undefined);
      assert.equal(h.applied.length, 1);
      // The withdrawal commits and the held source resumes on the ordinary
      // path the withdrawal left, once.
      const withdrawn = await withdrawing;
      await h.acked(a.p, 2);
      assert.ok(withdrawn.withdrawnAt >= withdrawn.decidedAt);
      assert.equal(b2.status, "received");
      assert.equal(h.applied.length, 2);
      assert.equal(h.applied[1].terminal, "t");
      assert.match(h.applied[1].text, /"text":"Remember WORD-b2. Reply OK."/);
      const live = await h.ledger();
      assert.deepEqual(live.claims.map((x) => x.messageId), ["om_b1"]);
      assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
      assert.deepEqual(live.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
      assert.equal(h.requests, 1);
      assert.equal(h.sends.length, 1);
      // The route object stays composed with its binding retired (only a
      // suspended route is replaced on withdrawal); the record is what says
      // the handover is over.
      const snapshot = await a.snapshot();
      assert.deepEqual(snapshot.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
      assert.equal(snapshot.ownerPilotStartAvailable, true);
    } finally {
      // Also on a failure: a gated send must return, or the route's drain —
      // and with it the plugin's close — waits forever.
      h.openRest();
      await a.plugin.close();
      await h.close();
    }
  },
);

// A transport disconnect while the decision holds the target. The stand-in's
// terminal fault is the SDK's reconnect exhaustion (fault code sdk_failed, the
// one the periodic check replaces). The host fences on it: every record of that
// connection is finished without an acknowledgement, whatever its callback
// returns later, and the worker is disposed — so neither "ignored" nor
// "received" can acknowledge anything, and the stand-in's redelivery below is a
// frame the test releases by hand, not a proof that Feishu redelivers. What the
// adapter can prove is what the held copy does once the decision completes:
//   decision first  — the copy resumes while its connection is still the
//                     project's current one (current() only changes when the
//                     periodic check replaces the connection);
//   recovered first — the copy resumes after the replacement. The replacement
//                     writes Core itself, so it cannot overtake a decision
//                     pinned on the Core write queue; the test pins the copy's
//                     re-entry instead (the runtime's claudeTargetReady, after
//                     the real one resolved) and lets the decision complete.
// In either order the copy never re-enters (a turn would start on a transport
// that cannot carry its reply): the composed route records it as unserved.
// With `uncomposable` the decision's own composition fails — the profile's
// executable is a link the test removes before the decision — so no route able
// to record the copy attaches.
async function disconnectDuringHold(t, { recoveredFirst, uncomposable = false }) {
  let periodicCheck;
  const h = await open(t, { periodic: (fn) => (periodicCheck = fn) });
  const m1 = source("om_d1", "Remember WORD-d1. Reply OK.", { createdAt: fresh() });
  let executable = claudeExecutable;
  if (uncomposable) {
    executable = join(h.f.domain.actualRoot, "claude-executable");
    await symlink(claudeExecutable, executable);
    t.after(() => rm(executable, { force: true }));
  }
  const a = await h.activate({
    executable,
    p: [m1, null],
    scenario: "post-ready-terminal",
  });
  const recovered = h.plan([m1, m1]);
  const recover = async () => {
    periodicCheck();
    await eventually(
      () => h.f.counts.workers === 3 && status("p")(a) === "connected",
      "the recovered connection",
    );
  };
  // The re-entry gate of the recovered-first ordering.
  const entry = deferred();
  let reentered;
  const parked = new Promise((resolve) => (reentered = resolve));
  if (recoveredFirst) {
    const original = a.runtime.claudeTargetReady.bind(a.runtime);
    a.runtime.claudeTargetReady = async (projectId) => {
      await original(projectId);
      if (projectId !== "p") return;
      reentered();
      await entry.promise;
    };
  }
  const queue = holdQueue(a.instance);
  t.after(async () => {
    entry.resolve();
    queue.release();
    h.openRest();
    await a.plugin.close();
    await h.close();
  });
  if (uncomposable) await rm(executable);
  const deciding = a.decide();
  h.release(a.p);
  await eventually(() => h.arrivals.length === 1, "the held source at the descriptor");
  const [d1] = h.arrivals;
  assert.deepEqual([d1.projectId, d1.held], ["p", true]);
  // The stand-in's terminal fault.
  Atomics.store(a.p, 8, 1);
  h.release(a.p);
  await eventually(() => status("p")(a) === "error", "the terminal fault");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(Atomics.load(a.p, 4), 0);
  assert.equal(d1.settledAt, undefined);
  assert.deepEqual((await h.ledger()).claims, []);
  assert.equal(h.requests, 0);
  // Release: the decision completes...
  queue.release();
  const decided = await deciding;
  if (recoveredFirst) {
    // ...its copy is parked at its re-entry, the connection is replaced, then
    // the copy re-enters.
    await parked;
    assert.equal(d1.settledAt, undefined);
    await recover();
    entry.resolve();
  }
  await eventually(() => d1.settledAt !== undefined, "the old copy settles", 120000);
  // Its worker is gone: nothing acknowledges it, whichever way it settled.
  assert.equal(Atomics.load(a.p, 4), 0);
  return { h, a, d1, decided, recover, recovered };
}

test(
  "a transport disconnect during the decision's hold, the decision completing before the connection is replaced: the held copy never re-enters the terminated connection (no claim, no turn, no model request, no send, nothing uncertain); the composed route records it as unserved (transport_terminated, visible in the snapshot), and the redelivered copy on the recovered connection is served exactly once (a further redelivery is a duplicate)",
  { timeout: 240000, skip },
  async (t) => {
    const { h, a, d1, decided, recover, recovered } = await disconnectDuringHold(t, {
      recoveredFirst: false,
    });
    assert.deepEqual(decided.routing, { status: "composed" });
    const live = await h.ledger();
    // The old copy settles without a turn: its receipt is acknowledged by
    // nobody (its worker is gone), and the route recorded it as unserved —
    // a ledger row, never a claim.
    assert.equal(d1.status, "ignored");
    assert.equal(d1.requests, 0);
    assert.deepEqual(d1.receipts, []);
    assert.equal(d1.legacy, 0);
    assert.equal(h.sends.length, 0);
    assert.equal(h.applied.length, 0);
    assert.deepEqual(live.claims, []);
    assert.deepEqual(live.turns, []);
    assert.deepEqual(live.receipts, []);
    assert.deepEqual(live.sessions, 0);
    assert.deepEqual(live.launches, []);
    assert.deepEqual(live.fenced, [{ messageId: "om_d1", reason: "transport_terminated" }]);
    assert.deepEqual(live.unserved, ["om_d1"]);
    // The record is readable where the target's state is: the route's status
    // and the snapshot's ownerPilotClaudeRouting.
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "composed", unserved: 1,
    });
    // Nothing to resend on recovery: no send was ever attempted.
    await recover();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(h.sends.length, 0);
    assert.deepEqual((await h.ledger()).receipts, []);
    // The redelivery on the recovered connection is the one service; a
    // further redelivery is a duplicate.
    h.release(recovered.gate);
    await h.acked(recovered.gate, 1);
    h.release(recovered.gate);
    await h.acked(recovered.gate, 2);
    assert.deepEqual(
      h.arrivals.map((x) => [x.messageId, x.held, x.status ?? x.error]),
      [["om_d1", true, "ignored"], ["om_d1", false, "received"], ["om_d1", false, "duplicate"]],
    );
    // The service's acknowledgement settled on its durable receipt; its turn
    // runs in the background — awaited here before the outcomes are read.
    await eventually(
      () => h.requests === 1 && h.sends.length === 1,
      "the redelivered copy's background turn",
      120000,
    );
    await eventually(
      async () => {
        const ledger = await h.ledger();
        return (
          ledger.turns.every((x) => x.status === "completed") &&
          ledger.receipts.length > 0 &&
          ledger.receipts.every((r) => r.state === "sent")
        );
      },
      "the redelivered copy's turn completed and its receipt sent",
      120000,
    );
    assert.equal(h.applied.length, 0);
    const after = await h.ledger();
    assert.deepEqual(after.claims.map((x) => x.messageId), ["om_d1"]);
    assert.deepEqual(after.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(after.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
    // The record stays as the trace of the unserved copy; what is owed is not.
    assert.deepEqual(after.fenced, [{ messageId: "om_d1", reason: "transport_terminated" }]);
    assert.deepEqual(after.unserved, []);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
  },
);

test(
  "a transport disconnect during the decision's hold, the connection replaced before the held copy resumes: the copy never re-enters and is recorded as unserved through the same route (no claim, no turn, no acknowledgement); the redelivered copy on the recovered connection is served exactly once through the composed route (a further redelivery is a duplicate)",
  { timeout: 240000, skip },
  async (t) => {
    const { h, a, d1, decided, recovered } = await disconnectDuringHold(t, {
      recoveredFirst: true,
    });
    assert.deepEqual(decided.routing, { status: "composed" });
    assert.equal(d1.status, "ignored");
    assert.equal(d1.error, undefined);
    assert.equal(d1.requests, 0);
    assert.equal(h.requests, 0);
    assert.equal(h.sends.length, 0);
    const before = await h.ledger();
    assert.deepEqual(before.claims, []);
    assert.deepEqual(before.turns, []);
    assert.deepEqual(before.receipts, []);
    assert.deepEqual(before.fenced, [{ messageId: "om_d1", reason: "transport_terminated" }]);
    assert.deepEqual(before.unserved, ["om_d1"]);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "composed", unserved: 1,
    });
    h.release(recovered.gate);
    await h.acked(recovered.gate, 1);
    const redelivered = h.arrivals.at(-1);
    assert.deepEqual(
      [redelivered.projectId, redelivered.messageId, redelivered.held, redelivered.status],
      ["p", "om_d1", false, "received"],
    );
    // The receipt settled the callback; the turn it authorized is awaited
    // through its background completion.
    await eventually(
      () => h.requests === 1 && h.sends.length === 1,
      "the redelivered copy's background turn",
      120000,
    );
    await eventually(
      async () => {
        const ledger = await h.ledger();
        return (
          ledger.turns.every((x) => x.status === "completed") &&
          ledger.receipts.length > 0 &&
          ledger.receipts.every((r) => r.state === "sent")
        );
      },
      "the redelivered copy's turn completed and its receipt sent",
      120000,
    );
    const live = await h.ledger();
    assert.deepEqual(live.claims.map((x) => x.messageId), ["om_d1"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(live.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
    assert.deepEqual(live.unserved, []);
    h.release(recovered.gate);
    await h.acked(recovered.gate, 2);
    assert.equal(h.arrivals.at(-1).status, "duplicate");
    assert.equal(h.requests, 1);
    assert.equal(h.sends.length, 1);
    assert.equal(h.applied.length, 0);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
  },
);

test(
  "a transport disconnect during the decision's hold while the decision's composition fails: with no route able to record the copy, it settles by the explicit refusal claude_handover_source_unconfirmed (no model request, no send, no claim, no record — the evidence limitation); the decision resolves suspended and fenced, and the redeliveries on the recovered connection are fenced with one owner notice, never served",
  { timeout: 240000, skip },
  async (t) => {
    const { h, a, d1, decided, recover, recovered } = await disconnectDuringHold(t, {
      uncomposable: true,
    });
    assert.deepEqual(decided.routing, { status: "suspended", code: "managed_claude_unavailable" });
    assert.equal(d1.status, undefined);
    assert.equal(d1.error, "claude_handover_source_unconfirmed");
    assert.equal(h.requests, 0);
    assert.equal(h.sends.length, 0);
    const before = await h.ledger();
    assert.deepEqual(before.claims, []);
    assert.deepEqual(before.fenced, []);
    assert.deepEqual(before.unserved, []);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "managed_claude_unavailable", fenced: true,
    });
    // Recovery does not serve it: the suspended route fences the target and
    // tells the owner once; the source is neither executed nor recorded.
    await recover();
    h.release(recovered.gate);
    await h.acked(recovered.gate, 1);
    h.release(recovered.gate);
    await h.acked(recovered.gate, 2);
    await eventually(() => h.sends.length === 1, "the owner's notice");
    await new Promise((r) => setTimeout(r, 300));
    assert.match(JSON.parse(h.sends[0].request.data.content).text, /Claude 私聊路由已暂停（managed_claude_unavailable）/);
    assert.deepEqual(
      h.arrivals.map((x) => [x.messageId, x.held, x.status ?? x.error]),
      [["om_d1", true, "claude_handover_source_unconfirmed"], ["om_d1", false, "ignored"], ["om_d1", false, "ignored"]],
    );
    assert.equal(h.requests, 0);
    assert.equal(h.sends.length, 1);
    assert.equal(h.applied.length, 0);
    const after = await h.ledger();
    assert.deepEqual(after.claims, []);
    assert.deepEqual(after.turns, []);
    assert.deepEqual(after.fenced, []);
  },
);

// WS2 (a system-test case): the transport host's callback deadline — 60 s, the
// isolated adapter's fixed value, not a test knob — expires while the copy
// waits at the decision's boundary. The host fences itself (callback_timeout)
// and disposes its worker: nothing acknowledges the copy from then on, and the
// connection it arrived on can carry neither it nor a reply. The decision
// still completes. What matters is that the copy never resumes onto the fenced
// host — a turn there would claim the source, ask the model and leave its
// reply uncertain for good (the withdrawal's claude_handover_send_unconfirmed)
// — and that the composed route records it as unserved instead, so the
// redelivery is its one service. With Fix B that recovery is the shared
// periodic transport check's own replacement of the fenced host — bounded,
// same generation — instead of the next activation; the replacement's write
// waits out the decision's pinned write, and the redelivered copy on the
// replacement is served there, its copies on the next activation duplicates.
test(
  "WS2, the transport host's 60 s callback deadline during the decision's hold: the host fences itself (callback_timeout) and disposes its worker while the copy waits — nothing of the copy reaches a claim, a turn, a model request or a send, and nothing acknowledges it; the decision completes and composes; the held copy never re-enters the fenced host: the composed route records it as unserved (transport_terminated, visible in the snapshot), nothing is uncertain and it settles without acknowledgement; the shared periodic transport check replaces the deadline-fenced host in place (bounded, same generation — the replacement's own write waits out the decision's pinned write, so it lands once the record is in effect), recovery no longer waits for the next activation, and the redelivered copy on the replacement is the one service; another project is served end to end; the next activation composes the route for the record in effect and its redelivered copies are duplicates",
  { timeout: 240000, skip },
  async (t) => {
    let periodicCheck;
    const h = await open(t, { periodic: (fn) => (periodicCheck = fn) });
    const m1 = source("om_t1", "Remember WORD-t1. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({
      p: [m1],
      q: [other("om_qt1", "ordinary private request om_qt1")],
    });
    let queue, deciding, closing;
    try {
      queue = holdQueue(a.instance);
      deciding = a.decide();
      h.release(a.p);
      await eventually(() => h.arrivals.length === 1, "the held source at the descriptor");
      const [t1] = h.arrivals;
      assert.deepEqual([t1.projectId, t1.messageId, t1.held], ["p", "om_t1", true]);
      assert.equal(a.runtime.claudeTargetHeld("p"), true);
      // Intact until the deadline: the copy waits, nothing acknowledges it,
      // its connection is up.
      await new Promise((r) => setTimeout(r, 50_000));
      assert.equal(status("p")(a), "connected");
      assert.equal(t1.settledAt, undefined);
      assert.equal(Atomics.load(a.p, 4), 0);
      // The host's own deadline: it fences itself and disposes its worker.
      await eventually(() => status("p")(a) === "error", "the host's callback deadline", 30_000);
      const fencedAfter = Date.now() - t1.at;
      t.diagnostic("the host fenced itself " + fencedAfter + " ms after the copy arrived");
      assert.ok(fencedAfter >= 55_000, "by the deadline, not a fault before it: " + fencedAfter);
      await eventually(
        () => h.f.hosts[0].getDisposalEvidence().grade === "isolated_worker_terminated",
        "the fenced host's worker disposed",
      );
      assert.equal(h.f.hosts[0].getHealthSnapshot().faultCode, "callback_timeout");
      assert.equal(a.runtime.project("p").componentHealth.transport.state, "blocked");
      // The copy waits on: no acknowledgement (its worker is gone), no claim,
      // no turn, no model request, no send, nothing on the ordinary path.
      assert.equal(t1.settledAt, undefined);
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 0);
      assert.equal(h.applied.length, 0);
      assert.equal(h.legacy.length, 0);
      assert.deepEqual((await h.ledger()).claims, []);
      assert.equal(status("q")(a), "connected");
      // Release: the decision completes and composes in this instance, and
      // the copy never re-enters the fenced host: the composed route records
      // it as unserved (a ledger row, never a claim) and it settles without
      // acknowledgement, a reply, or anything uncertain.
      const releasedAt = Date.now();
      queue.release();
      const decided = await deciding;
      assert.deepEqual(decided.routing, { status: "composed" });
      await eventually(() => t1.settledAt !== undefined, "the held copy settles", 10_000);
      t.diagnostic("the held copy settled " + (t1.settledAt - releasedAt) + " ms after the release");
      assert.equal(t1.status, "ignored");
      assert.equal(t1.error, undefined);
      assert.equal(t1.requests, 0);
      assert.deepEqual(t1.receipts, []);
      assert.equal(t1.legacy, 0);
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 0);
      assert.equal(h.applied.length, 0);
      assert.equal(h.legacy.length, 0);
      const live = await h.ledger();
      assert.deepEqual(live.claims, []);
      assert.deepEqual(live.turns, []);
      assert.deepEqual(live.receipts, []);
      assert.equal(live.sessions, 0);
      assert.deepEqual(live.launches, []);
      assert.deepEqual(live.fenced, [{ messageId: "om_t1", reason: "transport_terminated" }]);
      assert.deepEqual(live.unserved, ["om_t1"]);
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p", status: "composed", unserved: 1,
      });
      // The fault the fence reported reaches the state once the write queue
      // drained: the project's ingress is in error, by name. The fenced
      // connection is still the project's transport until the replacement
      // below.
      await eventually(
        () => a.runtime.project("p").componentHealth.ingress?.fault?.code === "EVENT_ERROR",
        "the ingress fault recorded",
      );
      assert.equal(status("p")(a), "error");
      // Another project, on its own connection, is served end to end.
      h.release(a.q);
      await h.acked(a.q, 1);
      await eventually(() => h.applied.length === 1, "the other project's source on the ordinary path");
      const [q1] = h.arrivals.filter((x) => x.projectId === "q");
      assert.deepEqual([q1.messageId, q1.held, q1.status], ["om_qt1", false, "received"]);
      assert.equal(h.applied[0].terminal, "tq");
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 0);
      // The shared periodic transport check replaces a host fenced by its own
      // deadline, in place (bounded, same generation): recovery no longer
      // waits for the next activation. The replacement's own write waited out
      // the decision's pinned write above, so it lands here; the redelivered
      // copy on the replacement is the one service.
      const replacement = h.plan([m1]);
      periodicCheck();
      await eventually(
        () => h.f.counts.workers === 3 && status("p")(a) === "connected",
        "the periodic check replaced the fenced host",
        15000,
      );
      h.release(replacement.gate);
      await h.acked(replacement.gate, 1);
      // The service's acknowledgement settled on its durable receipt; its
      // turn runs in the background — awaited here before the outcomes (and
      // this instance's close) are reached.
      await eventually(
        () => h.requests === 1 && h.sends.length === 1,
        "the redelivered copy's background turn",
        120000,
      );
      await eventually(
        async () => (await h.ledger()).turns.every((x) => x.status === "completed"),
        "the redelivered copy's turn completed",
        120000,
      );
      assert.equal(JSON.parse(h.sends[0].request.data.content).text, "stored WORD-t1\n\n【IDLE】");
      // The next activation composes the route for the record in effect: the
      // redelivery was already served on the replacement, so its copies are
      // duplicates — no second service, no second claim, no second send.
      closing = a.plugin.close();
      await closing;
      const b = await h.activate({ p: [m1, m1] });
      assert.deepEqual((await b.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p", status: "composed",
      });
      h.release(b.p);
      await h.acked(b.p, 1);
      await new Promise((r) => setTimeout(r, 300));
      h.release(b.p);
      await h.acked(b.p, 2);
      assert.deepEqual(
        h.arrivals.map((x) => [x.projectId, x.messageId, x.held, x.status ?? x.error]),
        [
          ["p", "om_t1", true, "ignored"],
          ["q", "om_qt1", false, "received"],
          ["p", "om_t1", false, "received"],
          ["p", "om_t1", false, "duplicate"],
          ["p", "om_t1", false, "duplicate"],
        ],
      );
      assert.equal(h.requests, 1);
      assert.equal(h.sends.length, 1);
      assert.equal(h.applied.length, 1);
      assert.equal(JSON.parse(h.sends[0].request.data.content).text, "stored WORD-t1\n\n【IDLE】");
      const after = await h.ledger();
      assert.deepEqual(after.claims.map((x) => x.messageId), ["om_t1"]);
      assert.deepEqual(after.turns.map((x) => x.status), ["completed"]);
      assert.deepEqual(after.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
      // The record stays as the trace of the unserved copy; what is owed is not.
      assert.deepEqual(after.fenced, [{ messageId: "om_t1", reason: "transport_terminated" }]);
      assert.deepEqual(after.unserved, []);
      assert.deepEqual((await b.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    } finally {
      // Also on a failure: the held write must not stay pinned (as in K1), the
      // decision is settled here, and the instance closes before the
      // harness's own cleanup.
      queue?.release();
      await Promise.allSettled([deciding, closing ?? a.plugin.close()]);
      await h.close();
    }
  },
);

// WS3 (a system-test case): the route's ledger cannot be written while the
// copy waits at the decision's boundary, and its transport terminated. The
// data directory is made read-only after the decision composed over the
// ledger it opened: every ledger write then fails (SQLite cannot create its
// rollback journal — "attempt to write a readonly database") while reads still
// work. The copy's re-entry is parked until then. With the route unable to
// record the copy as unserved, nothing may pretend it was received: the copy
// settles by the explicit refusal, nothing of it reaches a model request or a
// send, and nothing is recorded — the evidence limitation: the ledger and the
// panel show nothing of the loss. The directory writable again, the periodic
// check replaces the connection and the redelivered copy is the one service.
test(
  "WS3, a ledger that cannot be written and a transport disconnect during the decision's hold: the decision composes; the held copy, resuming once the data directory is read-only, is refused explicitly with claude_handover_source_unconfirmed (the route's record of it as unserved fails to write) — never received, no model request, no send, no acknowledgement, and nothing recorded in the ledger or the panel (the evidence limitation, kept); the directory writable again, the periodic check replaces the connection, another project is served end to end, and the redelivered copy is served exactly once (a further redelivery is a duplicate)",
  { timeout: 240000, skip },
  async (t) => {
    let periodicCheck;
    const h = await open(t, { periodic: (fn) => (periodicCheck = fn) });
    const root = h.f.domain.actualRoot;
    const m1 = source("om_t3", "Remember WORD-t3. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({
      p: [m1, null],
      q: [other("om_qt3", "ordinary private request om_qt3")],
      scenario: "post-ready-terminal",
    });
    const recovered = h.plan([m1, m1]);
    const recover = async () => {
      periodicCheck();
      await eventually(
        () => h.f.counts.workers === 3 && status("p")(a) === "connected",
        "the recovered connection",
      );
    };
    // The copy's re-entry is parked once the decision attached its route: the
    // directory is made read-only while the copy waits there.
    const entry = deferred();
    let reentered;
    const parked = new Promise((resolve) => (reentered = resolve));
    const original = a.runtime.claudeTargetReady.bind(a.runtime);
    a.runtime.claudeTargetReady = async (projectId) => {
      await original(projectId);
      if (projectId !== "p") return;
      reentered();
      await entry.promise;
    };
    let readOnly = false;
    const writable = async () => {
      if (!readOnly) return;
      readOnly = false;
      await chmod(root, 0o755);
    };
    const queue = holdQueue(a.instance);
    let guard, deciding;
    try {
      deciding = a.decide();
      h.release(a.p);
      await eventually(() => h.arrivals.length === 1, "the held source at the descriptor");
      const [t3] = h.arrivals;
      assert.deepEqual([t3.projectId, t3.messageId, t3.held], ["p", "om_t3", true]);
      // The stand-in's terminal fault.
      Atomics.store(a.p, 8, 1);
      h.release(a.p);
      await eventually(() => status("p")(a) === "error", "the terminal fault");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(t3.settledAt, undefined);
      assert.equal(h.requests, 0);
      // Release: the decision completes and composes over the ledger it
      // opened while the directory was writable; the copy is parked at its
      // re-entry.
      queue.release();
      const decided = await deciding;
      assert.deepEqual(decided.routing, { status: "composed" });
      await parked;
      assert.equal(t3.settledAt, undefined);
      await new Promise((r) => setTimeout(r, 300));
      // The ledger cannot be written: the data directory is read-only, so
      // SQLite cannot create the ledger's rollback journal and refuses every
      // write ("attempt to write a readonly database"); reads still work. For
      // the window, Core's own writes are held by the test's queue hold, so
      // the ledger is the only thing that fails.
      guard = holdQueue(a.instance);
      await chmod(root, 0o555);
      readOnly = true;
      const resumedAt = Date.now();
      entry.resolve();
      await eventually(() => t3.settledAt !== undefined, "the held copy settles", 10_000);
      await writable();
      guard.release();
      t.diagnostic("the held copy settled " + (t3.settledAt - resumedAt) + " ms after its re-entry");
      // The copy: refused explicitly, acknowledged by nobody (its worker is
      // gone), never a claim, a turn, a model request or a send — and never
      // the ordinary path.
      assert.equal(t3.error, "claude_handover_source_unconfirmed");
      assert.equal(t3.status, undefined);
      // The refusal carries the ledger's own error: the record of the copy as
      // unserved is what failed to write.
      assert.equal(t3.cause, "attempt to write a readonly database");
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 0);
      assert.equal(h.applied.length, 0);
      assert.equal(h.legacy.length, 0);
      // The evidence limitation, kept: nothing could be recorded and nothing
      // is — no claim, no turn, no fence, no unserved row — and the panel
      // shows the composed route with nothing owed.
      assert.deepEqual(await h.ledger(), {
        claims: [], sessions: 0, turns: [], launches: [], receipts: [], fenced: [], unserved: [],
        dispatches: [],
      });
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      // Recovery: the periodic check replaces the terminated connection;
      // nothing is resent (no send was ever attempted).
      await recover();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(h.sends.length, 0);
      assert.equal(h.requests, 0);
      assert.equal(h.f.hosts[0].getDisposalEvidence().grade, "isolated_worker_terminated");
      // Another project, on its own connection, is served end to end.
      h.release(a.q);
      await h.acked(a.q, 1);
      await eventually(() => h.applied.length === 1, "the other project's source on the ordinary path");
      const [q3] = h.arrivals.filter((x) => x.projectId === "q");
      assert.deepEqual([q3.messageId, q3.held, q3.status], ["om_qt3", false, "received"]);
      assert.equal(h.applied[0].terminal, "tq");
      // The redelivery on the recovered connection is the one service; a
      // further redelivery is a duplicate.
      h.release(recovered.gate);
      await h.acked(recovered.gate, 1);
      await eventually(() => h.sends.length === 1, "the redelivered copy's send");
      await new Promise((r) => setTimeout(r, 300));
      h.release(recovered.gate);
      await h.acked(recovered.gate, 2);
      assert.deepEqual(
        h.arrivals.map((x) => [x.projectId, x.messageId, x.held, x.status ?? x.error]),
        [
          ["p", "om_t3", true, "claude_handover_source_unconfirmed"],
          ["q", "om_qt3", false, "received"],
          ["p", "om_t3", false, "received"],
          ["p", "om_t3", false, "duplicate"],
        ],
      );
      assert.equal(h.requests, 1);
      assert.equal(h.sends.length, 1);
      assert.equal(h.applied.length, 1);
      assert.equal(JSON.parse(h.sends[0].request.data.content).text, "stored WORD-t3\n\n【IDLE】");
      const after = await h.ledger();
      assert.deepEqual(after.claims.map((x) => x.messageId), ["om_t3"]);
      assert.deepEqual(after.turns.map((x) => x.status), ["completed"]);
      assert.deepEqual(after.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
      assert.deepEqual(after.fenced, []);
      assert.deepEqual(after.unserved, []);
      assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    } finally {
      // Also on a failure: the directory is writable again first, then the
      // held writes are released (as in K1), the decision is settled here,
      // and the instance closes before the harness's own cleanup.
      entry.resolve();
      await writable();
      guard?.release();
      queue.release();
      h.openRest();
      await Promise.allSettled([deciding]);
      await a.plugin.close();
      await h.close();
    }
  },
);

// SW5 (a release gate): the route's ledger cannot be opened once the decision
// is in effect — its path holds a directory (SQLite cannot open it) or a file
// that is not the original ledger (not a database). The decision persists the
// record first and then composes nothing. The target must still be fenced
// precisely: the owner is told once across the resumed decision, nothing takes
// the ordinary path or reaches a model; the state is visible with its code; the
// crossing receipts are ordinary; and the withdrawal — with no composed route to
// vouch for a drain, over a ledger that cannot be read — refuses before the
// record and leaves the record and its fence; once the ledger is readable again
// the resumed decision composes and the withdrawal resolves. (Before the fix
// the decision rejected after its durable record, the resumed decision returned
// the activation-time route that fenced nothing — the anchor chat was ordinary
// — and the withdrawal deleted the record over an unreadable ledger.)
for (const [shape, plant, untouched] of [
  [
    "a directory",
    (file) => mkdir(file),
    async (file) => assert.equal((await stat(file)).isDirectory(), true),
  ],
  [
    "a file that is not the ledger",
    (file) => writeFile(file, "not a database\n"),
    async (file) => assert.equal(await readFile(file, "utf8"), "not a database\n"),
  ],
])
  test(
    `SW5, the ledger path holding ${shape} before the decision composes: the decision resolves suspended and fenced with its record durable and the boundary released, Core records the unverified path as blocked in the same attempt (never lifted), the anchor chat's sources are fenced with one owner notice across a resumed decision and never the ordinary path, a crossing decision is busy and a crossing withdrawal refused, the panel shows the suspended fenced state, the withdrawal refuses while the path is blocked (the record and its fence stay), and with the path cleared the resumed decision still refuses — nothing is created there, the block is what this round leaves, the fence stays and the withdrawal refuses the same way`,
    { timeout: 240000, skip },
    async (t) => {
      const h = await open(t);
      const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
      const s1 = source("om_s1", "Remember WORD-s1. Reply OK.", { createdAt: fresh() });
      const s2 = source("om_s2", "Remember WORD-s2. Reply OK.", { createdAt: fresh() });
      const s3 = source("om_s3", "Remember WORD-s3. Reply OK.", { createdAt: fresh() });
      const a = await h.activate({ p: [s1, s2, s3] });
      let queue;
      t.after(async () => {
        queue?.release();
        await a.plugin.close();
        await h.close();
      });
      // Before the decision: no record, no ledger; the activation-time
      // suspension names the target but fences nothing (nothing is handed over).
      assert.equal(existsSync(ledgerFile), false);
      assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p", status: "suspended", code: "managed_claude_unavailable", fenced: false,
      });
      assert.equal(await h.coreRecord(), undefined);
      queue = holdQueue(a.instance);
      const deciding = a.decide();
      assert.equal(a.runtime.claudeTargetHeld("p"), true);
      h.release(a.p);
      await h.sent(a.p, 1);
      await eventually(() => h.arrivals.length === 1, "the held source at the descriptor");
      assert.deepEqual([h.arrivals[0].messageId, h.arrivals[0].held], ["om_s1", true]);
      // Crossings while the decision holds the boundary: busy, and refused.
      await assert.rejects(a.decide(), { code: "claude_handover_busy" });
      await assert.rejects(a.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
      assert.equal(await h.persisted(), undefined);
      assert.equal(h.sends.length, 0);
      // Something Core never verified takes the ledger path before the decision
      // composes anything.
      await plant(ledgerFile);
      queue.release();
      const decided = await deciding;
      const { routing, ...entry } = decided;
      // Resolved, not rejected: the record is durable and the target fenced by
      // the route this instance holds for it. The path is recorded as blocked
      // — an observation of what sits there, never a ledger to adopt.
      assert.deepEqual(routing, { status: "suspended", code: "claude_handover_ledger_untrusted" });
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      assert.equal((await h.persisted()).handovers.length, 1);
      const record = await h.coreRecord();
      assert.equal(record.version, 1);
      assert.equal(record.intent, undefined);
      assert.equal(record.fileId, undefined);
      assert.equal(record.history.length, 1);
      assert.equal(record.history[0].kind, "blocked");
      assert.equal(record.history[0].handover, "p");
      // What Core saw there: a directory has no file identity and nothing to
      // digest; a file that is not the ledger is digested as it stands. Neither
      // is opened as a ledger (kindOfFile "other", empty unknown).
      assert.equal(record.history[0].kindOfFile, "other");
      assert.equal(record.history[0].empty, null);
      if (shape === "a directory") {
        assert.equal(record.history[0].fileId, null);
        assert.equal(record.history[0].digest, null);
      } else {
        assert.match(record.history[0].fileId, /^[0-9a-f]{64}$/);
        assert.equal(record.history[0].digest, createHash("sha256").update(await readFile(ledgerFile)).digest("hex"));
      }
      assert.equal(typeof record.history[0].at, "number");
      // The held source resumes through the fence: ignored and acknowledged,
      // one notice to the owner; no ordinary path, no model request.
      await h.acked(a.p, 1);
      await eventually(() => h.sends.length === 1, "the owner's notice");
      assert.match(
        JSON.parse(h.sends[0].request.data.content).text,
        /^Claude 私聊路由已暂停（claude_handover_ledger_untrusted）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。$/,
      );
      assert.equal(h.sends[0].request.data.receive_id, "oc_dm");
      assert.equal(h.sends[0].request.params.receive_id_type, "chat_id");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(h.arrivals[0].status, "ignored");
      assert.equal(h.applied.length, 0);
      assert.equal(h.requests, 0);
      const panel = await a.snapshot();
      assert.deepEqual(panel.ownerPilotClaudeRouting, {
        projectId: "p", status: "suspended", code: "claude_handover_ledger_untrusted", fenced: true,
      });
      assert.deepEqual(panel.ownerPilotClaudeHandover, {
        projectId: "p", decidedAt: entry.decidedAt, notBefore: entry.notBefore,
      });
      assert.equal(panel.ownerPilotStartAvailable, false);
      // A resumed decision: the same route and the same receipt, one record,
      // and the next source fenced without a second notice.
      assert.deepEqual(await a.decide(), decided);
      assert.equal((await h.persisted()).handovers.length, 1);
      h.release(a.p);
      await h.sent(a.p, 2);
      await h.acked(a.p, 2);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(
        h.arrivals.map((x) => [x.messageId, x.held, x.status ?? x.error]),
        [["om_s1", true, "ignored"], ["om_s2", false, "ignored"]],
      );
      assert.equal(h.sends.length, 1);
      assert.equal(h.applied.length, 0);
      assert.equal(h.requests, 0);
      // Nothing was written to the path, and the observation added nothing.
      await untouched(ledgerFile);
      assert.deepEqual(await h.coreRecord(), record);
      assert.deepEqual(await h.ledger(), {
        claims: [], sessions: 0, turns: [], launches: [], receipts: [], fenced: [], unserved: [],
        dispatches: [],
      });
      // The path is blocked in Core: no composed route can vouch for a drain
      // and nothing is read there, so the withdrawal refuses before touching
      // the record — the record and its fence are what the target has, and
      // they stay.
      await assert.rejects(a.withdraw(), { code: "claude_handover_ledger_blocked" });
      const kept = await h.persisted();
      assert.equal(kept.handovers.length, 1);
      assert.equal(kept.handovers[0].withdrawnAt, undefined);
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
        projectId: "p", status: "suspended", code: "claude_handover_ledger_untrusted", fenced: true,
      });
      assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
      assert.equal(h.sends.length, 1);
      // The path cleared: a free path is no proof of a first initialization
      // (the file may have been an old ledger, truncated or replaced), so the
      // resumed decision still refuses, nothing is created there, Core's record
      // is unchanged, the fence stays and the withdrawal refuses the same way.
      // The exit is not in the product this round (the release notes).
      await rm(ledgerFile, { recursive: true, force: true });
      const resumed = await a.decide();
      assert.deepEqual(resumed, decided);
      assert.equal(existsSync(ledgerFile), false);
      assert.ok(
        h.diagnostics.some((d) => /交接决定后未装配（claude_handover_ledger_blocked）/.test(d)),
        "the resumed decision names the block",
      );
      assert.deepEqual(await h.coreRecord(), record);
      await assert.rejects(a.withdraw(), { code: "claude_handover_ledger_blocked" });
      assert.deepEqual((await h.persisted()).handovers, kept.handovers);
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      const fenced = await a.snapshot();
      assert.deepEqual(fenced.ownerPilotClaudeRouting, {
        projectId: "p", status: "suspended", code: "claude_handover_ledger_untrusted", fenced: true,
      });
      assert.equal(fenced.ownerPilotStartAvailable, false);
      // The target's next source is fenced, never the ordinary path, with no
      // second notice.
      h.release(a.p);
      await h.acked(a.p, 3);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(h.arrivals[2].status, "ignored");
      assert.equal(h.applied.length, 0);
      assert.equal(h.requests, 0);
      assert.equal(h.sends.length, 1);
      assert.equal(
        h.diagnostics.filter((d) => /账本路径已被 Core 记录为阻塞|claude_handover_ledger_blocked/.test(d)).length >= 2,
        true,
      );
    },
  );

test(
  "W1, a ledger replaced after the composed route served a turn: the withdrawal refuses before touching the record — the drain is confirmed against the file the route opened, not against whatever is at its path — and the original file back lets the withdrawal resolve",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
    const original = ledgerFile + ".original";
    const s1 = source("om_w1x", "Remember WORD-w1x. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the served turn's send");
    await new Promise((r) => setTimeout(r, 300));
    const served = await h.ledger();
    assert.deepEqual(served.claims.map((x) => x.messageId), ["om_w1x"]);
    assert.deepEqual(served.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(served.launches, ["active"]);
    // Another file takes the ledger's place: a readable, empty SQLite ledger
    // (nothing of the route's), a different inode.
    await rename(ledgerFile, original);
    const stranger = new DatabaseSync(ledgerFile);
    stranger.exec("PRAGMA user_version=1");
    stranger.close();
    await assert.rejects(a.withdraw(), { code: "claude_handover_drain_unconfirmed" });
    const kept = await h.persisted();
    assert.equal(kept.handovers.length, 1);
    assert.equal(kept.handovers[0].withdrawnAt, undefined);
    assert.equal(a.runtime.claudeTargetHeld("p"), false);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "composed",
    });
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    // The original file back: the withdrawal resolves through the route.
    await rm(ledgerFile);
    await rename(original, ledgerFile);
    const withdrawn = await a.withdraw();
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
    const after = await a.snapshot();
    assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(after.ownerPilotClaudeHandover, undefined);
    assert.equal(after.ownerPilotStartAvailable, true);
  },
);

test(
  "W2, a route that served a turn and a path that holds a file Core never fixed before the restart: the activation holds a suspended fenced route for the record in effect (Core's record names the file it fixed, the path holds another — neither opened nor touched), the withdrawal refuses before touching the record with Core's own refusal, and once the original ledger is back the resumed decision composes and the withdrawal resolves",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
    const keptFile = ledgerFile + ".kept";
    const s1 = source("om_w2x", "Remember WORD-w2x. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1] });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the served turn's send");
    await new Promise((r) => setTimeout(r, 300));
    // Shutdown confirms the session stopped: the launch row says so.
    await a.plugin.close();
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
    // Core's record, fixed by the decision's composition, names the ledger.
    const record = await h.coreRecord();
    assert.equal(record.version, 1);
    assert.match(record.fileId, /^[a-f0-9]{64}$/);
    assert.equal(record.intent, undefined);
    // Another file takes the ledger's place before the restart: not a ledger
    // at all, and not the file Core fixed whatever it holds.
    await rename(ledgerFile, keptFile);
    await writeFile(ledgerFile, "not a database\n");
    const stranger = fileShape(await stat(ledgerFile));
    const b = await h.activate({ p: [] });
    t.after(async () => {
      await b.plugin.close();
      await h.close();
    });
    const suspended = await b.snapshot();
    assert.deepEqual(suspended.ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_ledger_replaced", fenced: true,
    });
    assert.deepEqual(suspended.ownerPilotClaudeHandover, {
      projectId: "p", decidedAt: decided.decidedAt, notBefore: decided.notBefore,
    });
    assert.equal(suspended.ownerPilotStartAvailable, false);
    await assert.rejects(b.withdraw(), { code: "claude_handover_ledger_replaced", detail: { phase: "fixed" } });
    const kept = await h.persisted();
    assert.equal(kept.handovers.length, 1);
    assert.equal(kept.handovers[0].withdrawnAt, undefined);
    assert.equal(b.runtime.claudeTargetHeld("p"), false);
    // The stranger is neither opened nor adopted nor removed, and Core's
    // record is not reshaped by the refusal: nothing blocked, nothing pending,
    // the same fixed file.
    assert.equal(await readFile(ledgerFile, "utf8"), "not a database\n");
    assert.deepEqual(fileShape(await stat(ledgerFile)), stranger);
    assert.deepEqual(await h.coreRecord(), record);
    // The ledger back: the resumed decision composes, and the withdrawal
    // drains through that route.
    await rm(ledgerFile);
    await rename(keptFile, ledgerFile);
    assert.deepEqual((await b.decide()).routing, { status: "composed" });
    const withdrawn = await b.withdraw();
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
    assert.deepEqual(await h.coreRecord(), record);
    const after = await b.snapshot();
    assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(after.ownerPilotClaudeHandover, undefined);
    assert.equal(after.ownerPilotStartAvailable, true);
  },
);

test(
  "W4, a route that served a turn and the fixed ledger emptied in place (the same file, zero bytes) before the restart: the activation refuses with claude_handover_ledger_damaged (the route suspended and fenced for the record in effect, the file never initialized as a fresh ledger, Core's record unchanged), the answered source's redelivery is ignored (no claim, turn or model request; the owner told once) while the other project serves, the withdrawal refuses with the same code before touching the record; once the original content is back in the same file the resumed decision composes, the redelivery is a duplicate and the withdrawal resolves",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
    const s1 = source("om_w4x", "Remember WORD-w4x. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1] });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the served turn's send");
    await new Promise((r) => setTimeout(r, 300));
    // Shutdown confirms the session stopped: the launch row says so.
    await a.plugin.close();
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
    // Core's record, fixed by the decision's composition, names the ledger.
    const record = await h.coreRecord();
    assert.equal(record.version, 1);
    assert.match(record.fileId, /^[a-f0-9]{64}$/);
    assert.equal(record.intent, undefined);
    const original = await readFile(ledgerFile);
    const fixed = fileShape(await stat(ledgerFile));
    // The same file emptied in place: the identity Core fixed survives it, the
    // ledger does not — and a read-write constructor over it would build a
    // fresh ledger under the fixed identity, with no claim left to deny.
    await writeFile(ledgerFile, "");
    const emptied = fileShape(await stat(ledgerFile));
    assert.equal(emptied.ino, fixed.ino);
    assert.equal(emptied.size, 0);
    const again = source("om_w4x", "Remember WORD-w4x. Reply OK.", { createdAt: fresh() });
    const third = source("om_w4x", "Remember WORD-w4x. Reply OK.", { createdAt: fresh() });
    const b = await h.activate({
      p: [again, third],
      q: [other("om_w4q", "ordinary private request om_w4q")],
    });
    t.after(async () => {
      await b.plugin.close();
      await h.close();
    });
    const suspended = await b.snapshot();
    assert.deepEqual(suspended.ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "claude_handover_ledger_damaged", fenced: true,
    });
    assert.deepEqual(suspended.ownerPilotClaudeHandover, {
      projectId: "p", decidedAt: decided.decidedAt, notBefore: decided.notBefore,
    });
    assert.equal(suspended.ownerPilotStartAvailable, false);
    assert.deepEqual(
      h.diagnostics.filter((d) => /claude_handover_ledger_damaged/.test(d)),
      [
        "[Cingcing] Claude 私聊路由未装配（claude_handover_ledger_damaged），仅挂起提案中归属可验证的项目 p；其他项目不受影响。 The file Core fixed at the Claude ledger path no longer holds an intact ledger of this product's schema (empty); put the original content back",
      ],
    );
    // Never initialized: the same empty file, and Core's record is not reshaped
    // by the refusal — nothing blocked, nothing pending, the same fixed file.
    assert.deepEqual(fileShape(await stat(ledgerFile)), emptied);
    assert.deepEqual(await h.coreRecord(), record);
    // The withdrawal names the ledger's own refusal before touching the record.
    await assert.rejects(b.withdraw(), { code: "claude_handover_ledger_damaged", detail: { phase: "fixed" } });
    const kept = await h.persisted();
    assert.equal(kept.handovers.length, 1);
    assert.equal(kept.handovers[0].withdrawnAt, undefined);
    assert.equal(b.runtime.claudeTargetHeld("p"), false);
    // The answered source's redelivery: fenced by the record alone — ignored,
    // never the ordinary path, no claim, turn, request or send — while the
    // other project serves through its terminal.
    h.release(b.p);
    h.release(b.q);
    await h.acked(b.p, 1);
    await h.acked(b.q, 1);
    await eventually(() => h.applied.length === 1, "the other project's terminal input");
    await new Promise((r) => setTimeout(r, 300));
    const redelivery = h.arrivals.filter((x) => x.projectId === "p").at(-1);
    assert.deepEqual(
      [redelivery.messageId, redelivery.held, redelivery.status ?? redelivery.error],
      ["om_w4x", false, "ignored"],
    );
    assert.equal(h.requests, 1);
    // Two transport sends in all: the served turn's reply, and the owner's one
    // notice of the suspension — nothing for the redelivery itself.
    assert.deepEqual(
      h.sends.map((s) => JSON.parse(s.request.data.content).text),
      [
        "stored WORD-w4x\n\n【IDLE】",
        "Claude 私聊路由已暂停（claude_handover_ledger_damaged）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。",
      ],
    );
    assert.equal(h.applied[0].terminal, "tq");
    assert.match(h.applied[0].text, /"text":"ordinary private request om_w4q"/);
    assert.deepEqual(fileShape(await stat(ledgerFile)), emptied);
    assert.deepEqual(await h.coreRecord(), record);
    // The original content back in the same file: the resumed decision composes
    // the route over it (the composition checks the file read only first), the
    // redelivery is a duplicate — nothing runs again — and the withdrawal
    // drains through that route.
    await writeFile(ledgerFile, original);
    assert.equal(fileShape(await stat(ledgerFile)).ino, fixed.ino);
    assert.deepEqual((await b.decide()).routing, { status: "composed" });
    h.release(b.p);
    await h.acked(b.p, 2);
    await new Promise((r) => setTimeout(r, 300));
    const duplicate = h.arrivals.filter((x) => x.projectId === "p").at(-1);
    assert.deepEqual(
      [duplicate.messageId, duplicate.held, duplicate.status ?? duplicate.error],
      ["om_w4x", false, "duplicate"],
    );
    assert.equal(h.requests, 1);
    assert.equal(h.sends.length, 2);
    assert.equal(h.applied.length, 1);
    const withdrawn = await b.withdraw();
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    const live = await h.ledger();
    assert.deepEqual(live.launches, ["stopped"]);
    assert.deepEqual(live.claims.map((x) => x.messageId), ["om_w4x"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(live.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
    assert.deepEqual(await h.coreRecord(), record);
    const after = await b.snapshot();
    assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(after.ownerPilotClaudeHandover, undefined);
    assert.equal(after.ownerPilotStartAvailable, true);
  },
);

test(
  "W3, a suspended route over a readable ledger whose launch is not stopped: the activation holds the suspended fenced route for the record in effect, and the withdrawal refuses before touching the record (the ledger itself says a launch of the target's conversation is in flight, and no composed route can vouch for a drain); the launch settled in the ledger, the withdrawal resolves through the residual that confirmed it, and the next source is ordinary",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const ledgerFile = join(h.f.domain.actualRoot, "managed-claude.sqlite");
    const s1 = source("om_w3x", "Remember WORD-w3x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_w3y", "Remember WORD-w3y. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1, s2] });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the served turn's send");
    await new Promise((r) => setTimeout(r, 300));
    // Shutdown confirms the session stopped: the launch row says so.
    await a.plugin.close();
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
    const requests = h.requests;
    // A restart whose proposal cannot compose (its executable is gone): the
    // record in effect holds a suspended route, over the readable ledger this
    // time — its residual reads the route's own rows.
    const b = await h.activate({
      executable: join(h.f.domain.actualRoot, "claude-executable"),
      p: [s2],
    });
    t.after(async () => {
      await b.plugin.close();
      await h.close();
    });
    const suspended = await b.snapshot();
    assert.deepEqual(suspended.ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "managed_claude_unavailable", fenced: true,
    });
    assert.deepEqual(suspended.ownerPilotClaudeHandover, {
      projectId: "p", decidedAt: decided.decidedAt, notBefore: decided.notBefore,
    });
    assert.equal(suspended.ownerPilotStartAvailable, false);
    // The ledger comes to say the launch never stopped — what a route that
    // lost its shutdown confirmation leaves behind.
    const say = (state) => {
      const db = new DatabaseSync(ledgerFile);
      try {
        db.exec(`UPDATE managed_launches SET state='${state}'`);
      } finally {
        db.close();
      }
    };
    await say("active");
    await assert.rejects(b.withdraw(), { code: "claude_handover_drain_unconfirmed" });
    const kept = await h.persisted();
    assert.equal(kept.handovers.length, 1);
    assert.equal(kept.handovers[0].withdrawnAt, undefined);
    assert.equal(b.runtime.claudeTargetHeld("p"), false);
    assert.deepEqual((await b.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p", status: "suspended", code: "managed_claude_unavailable", fenced: true,
    });
    assert.equal((await b.snapshot()).ownerPilotStartAvailable, false);
    assert.equal(h.sends.length, 1);
    // The launch settled in the ledger: the withdrawal resolves through the
    // residual that confirmed it — the record withdrawn, the fence gone with
    // it, no route composed, the next source ordinary.
    say("stopped");
    const withdrawn = await b.withdraw();
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    const after = await b.snapshot();
    assert.deepEqual(after.ownerPilotClaudeRouting, { projectId: "p", status: "unavailable" });
    assert.equal(after.ownerPilotClaudeHandover, undefined);
    assert.equal(after.ownerPilotStartAvailable, true);
    await assert.rejects(b.withdraw(), { code: "owner_pilot_handover_not_in_effect" });
    h.release(b.p);
    await h.acked(b.p, 1);
    await eventually(() => h.applied.length === 1, "the ordinary path after the withdrawal");
    assert.equal(h.applied[0].terminal, "t");
    assert.match(h.applied[0].text, /"text":"Remember WORD-w3y. Reply OK."/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.sends.length, 1);
    assert.equal(h.requests, requests);
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
  },
);

// The withdrawal's own turn window. A withdrawal gives the binding's in-flight
// turn a bound to finish on its own; past it, the session stops and the ledger
// settles what the stop left, from its rows alone: a turn that never completed
// is never answered (no reply exists to send), a reply whose delivery is
// pending with no attempt provably never left, and a reply whose send began
// and ended unknown is a refusal for the operator — never a settlement, never
// a resend. A refusal changes neither the binding nor the record.
const withdrawalDiagnostics = (h) => h.diagnostics.filter((d) => /Claude 私聊撤回/.test(d));
// What says a file is the same physical file, and was not written: identity
// and size and times (never atime, which a read moves).
const fileShape = ({ ino, dev, size, mtimeMs, birthtimeMs }) => ({
  ino, dev, size, mtimeMs, birthtimeMs,
});

test(
  "W5, a turn in flight at the withdrawal that never completes on its own: the withdrawal gives it its bound, then stops its session and settles the turn as never answered — no reply is sent, the record is withdrawn, the settlement is in the ledger under its source with one diagnostic and the snapshot's abandoned count; the interrupted source stays a claim (its redelivery kept out, nothing resent), and the next source is ordinary",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_w5x", "Remember WORD-w5x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_w5y", "Remember WORD-w5y. Reply OK.", { createdAt: fresh() + 5000 });
    const a = await h.activate({ p: [s1, s1, s2] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 1, "the gated model request", 120000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.sends.length, 0);
    const [x] = h.arrivals;
    assert.deepEqual([x.messageId, x.held, x.status], ["om_w5x", false, "received"]);
    // The acknowledgement settled on the durable receipt; the turn it
    // authorized is the gated model request below, in flight.
    // The withdrawal waits for the turn up to its bound, then stops it.
    const startedAt = Date.now();
    const withdrawing = a.withdraw();
    assert.equal(a.runtime.claudeTargetHeld("p"), true);
    const withdrawn = await withdrawing;
    const elapsed = Date.now() - startedAt;
    t.diagnostic("a withdrawal with an in-flight turn resolved in " + elapsed + " ms");
    assert.ok(elapsed >= 29_000, "the turn got its bound: " + elapsed);
    assert.ok(elapsed < 60_000, "bounded: " + elapsed);
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    await h.acked(a.p, 1);
    // The turn never completed: no reply exists, and the model saw the source
    // once. What the owner heard instead is the route's own wire: the fixed
    // "processing" sentence once the turn ran past the start-notice
    // threshold, then the one blocked sentence owed to a settlement without
    // a reply — never silence, never an invented reply. Its stop is
    // confirmed (the launch stopped, the writer released) and the settlement
    // names its source. Each notice uuid is the route's deterministic
    // per-source dedupe key: sha256 of kind:projectId:sourceKey, 32 hex.
    assert.equal(h.requests, 1);
    assert.deepEqual(
      h.sends.map((s) => s.request.data),
      [
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【执行中】已收到，正在处理。" }),
          uuid: "084caf37f3ad1033b3ed95a1b21ef4ad",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。" }),
          uuid: "7d4d9bd165ed3910874e8726f77c6a8b",
        },
      ],
    );
    const live = await h.ledger();
    assert.deepEqual(live.claims.map((c) => c.messageId), ["om_w5x"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["uncertain"]);
    assert.deepEqual(live.receipts, []);
    assert.deepEqual(live.launches, ["stopped"]);
    assert.deepEqual(await h.settled(), [
      { kind: "interrupted", sourceKey: "om_w5x", turnStatus: "uncertain", reason: "physical_stop_unreconciled" },
    ]);
    const snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, { projectId: "p", status: "composed", abandoned: 1 });
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.deepEqual(withdrawalDiagnostics(h), [
      "[Cingcing] Claude 私聊撤回：项目 p 有 1 个轮次结清为未回答（已中断或未尝试发送），来源见账本 claude_withdrawn_turns；其余回复均已送达。",
    ]);
    // The interrupted source is never served again: its redelivery stays a
    // claim the retired binding keeps out (ignored, never the ordinary path,
    // never a new turn); the next source takes the ordinary path.
    h.release(a.p);
    await h.acked(a.p, 2);
    h.release(a.p);
    await h.acked(a.p, 3);
    await eventually(() => h.applied.length === 1, "the next source on the ordinary path");
    assert.deepEqual(
      h.arrivals.map((x) => [x.messageId, x.status ?? x.error]).slice(1),
      [["om_w5x", "ignored"], ["om_w5y", "received"]],
    );
    assert.equal(h.applied[0].terminal, "t");
    assert.match(h.applied[0].text, /"text":"Remember WORD-w5y. Reply OK."/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.requests, 1);
    // Nothing further was sent: the next source took the ordinary path, and
    // the withdrawal's own resolution sent nothing.
    assert.equal(h.sends.length, 2);
    assert.equal(withdrawalDiagnostics(h).length, 1);
  },
);

test(
  "W6, a turn in flight at the withdrawal that completes within the bound: the withdrawal waits for it, its reply is sent and receipted, the session stops, nothing is settled as never answered (no settlement row, no count, no diagnostic), and the record is withdrawn",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_w6x", "Remember WORD-w6x. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 1, "the gated model request", 120000);
    const startedAt = Date.now();
    const withdrawing = a.withdraw();
    assert.equal(a.runtime.claudeTargetHeld("p"), true);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(h.sends.length, 0);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    h.openModel();
    const withdrawn = await withdrawing;
    const elapsed = Date.now() - startedAt;
    t.diagnostic("a withdrawal for a completing turn resolved in " + elapsed + " ms");
    assert.ok(elapsed < 29_000, "the turn finished within its bound: " + elapsed);
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the reply's send");
    const live = await h.ledger();
    assert.deepEqual(live.claims.map((c) => c.messageId), ["om_w6x"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(live.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
    assert.deepEqual(live.launches, ["stopped"]);
    assert.deepEqual(await h.settled(), []);
    assert.equal(h.requests, 1);
    assert.equal(JSON.parse(h.sends[0].request.data.content).text, "stored WORD-w6x\n\n【IDLE】");
    const snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.deepEqual(withdrawalDiagnostics(h), []);
  },
);

test(
  "W7, a reply whose transport send ended unknown before the withdrawal: the withdrawal refuses with claude_handover_send_unconfirmed before anything is stopped and before the record changes (the ledger cannot prove the reply unsent, and nothing is resent), naming the unknown delivery by source, attempt and state and the operator's only exit, the refusal is one diagnostic and the snapshot's unconfirmed count, the binding still serves the target's next source end to end, and a second withdrawal refuses the same way without stopping the session",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_w7x", "Remember WORD-w7x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_w7y", "Remember WORD-w7y. Reply OK.", { createdAt: fresh() + 5000 });
    const a = await h.activate({ p: [s1, s2] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.failRest();
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1 && h.sends[0].failed, "the failed send", 120000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.requests, 1);
    const failed = await h.ledger();
    assert.deepEqual(failed.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(failed.receipts.map((r) => [r.state, r.attemptId]), [
      ["uncertain", h.sends[0].request.data.uuid],
    ]);
    // The withdrawal refuses at once, read-only: the reply's send began and
    // ended unknown. Nothing is stopped (the launch stays active, the
    // session serves on), the record, the route and the fence stay; nothing
    // is resent. The refusal names the delivery by source, attempt and
    // state, and the only exit: an authoritative receipt for that very
    // delivery — never a resend, a forced status or a deleted ledger.
    const startedAt = Date.now();
    await assert.rejects(a.withdraw(), (error) => {
      assert.equal(error.code, "claude_handover_send_unconfirmed");
      assert.equal(error.unknown, 1);
      assert.deepEqual(error.unconfirmed, [
        {
          turnId: error.unconfirmed[0].turnId,
          outboxId: error.unconfirmed[0].outboxId,
          sourceKey: "om_w7x",
          attemptId: h.sends[0].request.data.uuid,
          state: "uncertain",
        },
      ]);
      assert.deepEqual(error.unsettled, []);
      return true;
    });
    assert.ok(Date.now() - startedAt < 29_000, "refused without the bound");
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    assert.equal(a.runtime.claudeTargetHeld("p"), false);
    assert.equal(h.sends.length, 1);
    assert.equal(h.requests, 1);
    assert.deepEqual((await h.ledger()).launches, ["active"]);
    assert.deepEqual(withdrawalDiagnostics(h), [
      `[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_w7x（尝试 ${h.sends[0].request.data.uuid}，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本。`,
    ]);
    const refused = await a.snapshot();
    assert.deepEqual(refused.ownerPilotClaudeRouting, { projectId: "p", status: "composed", unconfirmed: 1 });
    assert.equal(refused.ownerPilotClaudeHandover.projectId, "p");
    assert.equal(refused.ownerPilotStartAvailable, false);
    // The binding still serves the handover: the next source is a new turn of
    // the same conversation, answered and sent.
    h.release(a.p);
    await h.acked(a.p, 2);
    await eventually(() => h.sends.length === 2, "the next source's reply", 120000);
    assert.deepEqual(
      h.arrivals.map((x) => [x.messageId, x.status ?? x.error]).slice(1),
      [["om_w7y", "received"]],
    );
    assert.equal(JSON.parse(h.sends[1].request.data.content).text, "stored WORD-w7x\n\n【IDLE】");
    // The session the refusal left serving keeps its memory: the fake model
    // answers with the first word it saw in that session — the second turn
    // ran in the same session, which nothing stopped.
    assert.equal(h.requests, 2);
    await eventually(
      async () => {
        const l = await h.ledger();
        return (
          l.turns.map((x) => x.status).join() === "completed,completed" &&
          l.receipts.map((r) => r.state).join() === "uncertain,sent"
        );
      },
      "the next turn's completion and receipt",
      120000,
    );
    const live = await h.ledger();
    assert.deepEqual(live.claims.map((c) => c.messageId), ["om_w7x", "om_w7y"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed", "completed"]);
    assert.deepEqual(live.receipts.map((r) => r.state), ["uncertain", "sent"]);
    assert.deepEqual(await h.settled(), []);
    // A second withdrawal refuses the same way, and stops nothing either:
    // the one launch stays active — the second source ran as a new turn of
    // the session the first refusal left serving, which still serves; the
    // unknown reply stays so.
    await assert.rejects(a.withdraw(), { code: "claude_handover_send_unconfirmed", unknown: 1 });
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.sends.length, 2);
    assert.equal(h.requests, 2);
    assert.deepEqual((await h.ledger()).launches, ["active"]);
    assert.equal(
      withdrawalDiagnostics(h).filter((d) => /被拒（claude_handover_send_unconfirmed）/.test(d)).length,
      2,
    );
  },
);

// What "received" says at the entry, and what tells a source that never ran
// apart. A turn in flight is cut by the withdrawal: its acknowledgement is
// received — the strict shape, unchanged — while the ledger and the snapshot
// say it never completed (the turn uncertain, the settlement interrupted,
// abandoned 1). A second source arriving while the turn is in flight now
// reaches the route: the first callback settled on its durable receipt, so
// the transport host's one-parent-callback-at-a-time lane is free while the
// turn itself still runs — the claim lands behind it in the binding's turn
// order. The same withdrawal cuts it as never started (its only dispatch was
// refused before any launch): fenced withdrawn_before_turn, the snapshot's
// neverServed count, deduped and never replayed — never the ordinary path.
test(
  "W8, a turn in flight cut by the withdrawal with a second source claimed behind it: the cut turn's acknowledgement is received (the strict shape unchanged) while the ledger and the snapshot say it never completed (turn uncertain, settlement interrupted, abandoned 1); the second source, its callback entered once the first receipt freed the lane, is claimed behind the running turn and cut by the same withdrawal as never started (dispatch refused before any launch, fenced withdrawn_before_turn, the snapshot's neverServed 1) — never a turn of its own, never the ordinary path; the cut source's redelivery is ignored",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_w8x", "Remember WORD-w8x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_w8y", "Remember WORD-w8y. Reply OK.", { createdAt: fresh() + 5000 });
    const a = await h.activate({ p: [s1, s2, s1] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 1, "the gated model request", 120000);
    // The second source while the turn is in flight: the first callback
    // settled on its durable receipt, so the connection's event lane is
    // free — the frame leaves, the callback enters, and the route claims it
    // behind the first source's still-running turn (the binding's turn
    // order), with its own receipt settling at once.
    h.release(a.p);
    await h.sent(a.p, 2);
    await eventually(() => h.arrivals.length === 2, "the second source at the descriptor");
    const [x, y] = h.arrivals;
    assert.deepEqual([x.messageId, x.held, x.status], ["om_w8x", false, "received"]);
    assert.deepEqual([y.messageId, y.held, y.status], ["om_w8y", false, "received"]);
    assert.equal(h.requests, 1);
    assert.equal(h.sends.length, 0);
    const queued = await h.ledger();
    assert.deepEqual(queued.claims.map((c) => c.messageId), ["om_w8x", "om_w8y"]);
    assert.deepEqual(queued.dispatches.map((d) => d.sourceKey), ["om_w8x"]);
    // The withdrawal gives the turn its bound, then stops it.
    const startedAt = Date.now();
    const withdrawing = a.withdraw();
    assert.equal(a.runtime.claudeTargetHeld("p"), true);
    const withdrawn = await withdrawing;
    const elapsed = Date.now() - startedAt;
    t.diagnostic("a withdrawal with an in-flight turn and a claimed second source resolved in " + elapsed + " ms");
    assert.ok(elapsed >= 29_000, "the turn got its bound: " + elapsed);
    assert.ok(elapsed < 60_000, "bounded: " + elapsed);
    assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
    // The cut turn's callback settled as received at its durable receipt —
    // and only that: the model saw the source once, no reply exists; the
    // ledger and the snapshot say it never completed. What the owner heard
    // is the route's own wire: the cut turn's "processing" sentence, its
    // blocked settlement sentence, then the queued source's one fixed
    // sentence for a dispatch refused before any launch — never silence,
    // never an invented reply. Each notice uuid is the route's deterministic
    // per-source dedupe key: sha256 of kind:projectId:sourceKey, 32 hex.
    assert.equal(x.status, "received");
    assert.equal(h.requests, 1);
    assert.deepEqual(
      h.sends.map((s) => s.request.data),
      [
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【执行中】已收到，正在处理。" }),
          uuid: "82f6414529c8106918caa1f35c61a8aa",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。" }),
          uuid: "0cb050ec09e84d283846a3586d1b59d1",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。" }),
          uuid: "76c60f75b96c64420b33ad24101326e8",
        },
      ],
    );
    // The claim queued behind the cut turn is cut with the same withdrawal:
    // never started (its only dispatch was refused before any launch), kept
    // out as never served — deduped, never replayed, never the ordinary path.
    assert.equal(y.status, "received");
    assert.equal(h.applied.length, 0);
    const live = await h.ledger();
    assert.deepEqual(live.claims.map((c) => c.messageId), ["om_w8x", "om_w8y"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["uncertain"]);
    assert.deepEqual(live.launches, ["stopped"]);
    assert.deepEqual(live.receipts, []);
    assert.deepEqual(live.fenced, [{ messageId: "om_w8y", reason: "withdrawn_before_turn" }]);
    assert.deepEqual(live.unserved, []);
    assert.deepEqual(
      live.dispatches.map((d) => [d.sourceKey, d.launch !== null, d.session !== null]),
      [["om_w8x", true, true], ["om_w8y", false, false]],
    );
    assert.deepEqual(await h.settled(), [
      { kind: "interrupted", sourceKey: "om_w8x", turnStatus: "uncertain", reason: "physical_stop_unreconciled" },
    ]);
    const snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, {
      projectId: "p", status: "composed", abandoned: 1, neverServed: 1,
    });
    assert.equal(snapshot.ownerPilotClaudeHandover, undefined);
    assert.equal(snapshot.ownerPilotStartAvailable, true);
    assert.deepEqual(withdrawalDiagnostics(h), [
      "[Cingcing] Claude 私聊撤回：项目 p 有 1 个轮次结清为未回答（已中断或未尝试发送），来源见账本 claude_withdrawn_turns；其余回复均已送达。",
      "[Cingcing] Claude 私聊撤回：项目 p 有 1 个已认领但从未启动的来源标为未服务（claude_fenced_sources，原因 withdrawn_before_turn）；保持去重，不重放。",
    ]);
    // The cut source's redelivery stays out (its claim stands: ignored, never
    // a replay, never the ordinary path); nothing ran again.
    h.release(a.p);
    await h.acked(a.p, 3);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.arrivals[2].status, "ignored");
    assert.equal(h.requests, 1);
    // Nothing further was sent: the redelivery stayed out, nothing ran again.
    assert.equal(h.sends.length, 3);
    assert.equal(h.applied.length, 0);
    assert.equal(withdrawalDiagnostics(h).length, 2);
  },
);

// The bound's own refusal, through the handler, with a source queued behind
// the cut that opens a fresh turn during the grace and keeps the chain busy
// past the bound: the refusal names THIS stop's own work — the turn it cut,
// the source the blocked session refused behind it, nothing served through,
// nothing marked — in the operator log and on the panel, and the route
// serves on.
test(
  "W9, a withdrawal refused by a turn still in flight past the bound (a source queued behind the cut opens a fresh hung turn during the grace): the refusal's operator log and the panel name this stop's own dispositions — the cut turn, the source refused behind it, nothing drained, nothing marked — and the route serves on",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_w9x", "Remember WORD-w9x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_w9y", "Remember WORD-w9y. Reply OK.", { createdAt: fresh() + 5000 });
    const s3 = source("om_w9z", "Remember WORD-w9z. Reply OK.", { createdAt: fresh() + 10000 });
    const a = await h.activate({ p: [s1, s2, s3] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 1, "the gated model request", 120000);
    // The second and third sources while the turn is in flight: each callback
    // settles on its durable receipt, so the lane frees; the route claims
    // them behind the first source's still-running turn.
    h.release(a.p);
    await h.sent(a.p, 2);
    h.release(a.p);
    await h.sent(a.p, 3);
    await eventually(() => h.arrivals.length === 3, "the queued sources at the descriptor", 120000);
    assert.deepEqual(h.arrivals.map((x) => [x.messageId, x.held, x.status]), [
      ["om_w9x", false, "received"],
      ["om_w9y", false, "received"],
      ["om_w9z", false, "received"],
    ]);
    // The withdrawal stops the turn it finds, the second source is refused by
    // the session the cut leaves blocked, and the third opens a fresh hung
    // turn — the chain stays busy past the bound, and the withdrawal refuses.
    const startedAt = Date.now();
    const refusal = await a.withdraw().then(
      () => null,
      (error) => error,
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(refusal?.code, "claude_handover_turn_in_flight");
    assert.ok(elapsed >= 29_000, "the turn got its bound: " + elapsed);
    assert.ok(elapsed < 95_000, "bounded: " + elapsed);
    // The refusal's own fields and the operator log name this stop's work.
    assert.deepEqual(
      {
        interrupted: refusal.interrupted,
        refused: refusal.refused,
        neverServed: refusal.neverServed,
        drained: refusal.drained,
      },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
    );
    const refusedLine = withdrawalDiagnostics(h).find((l) => l.includes("claude_handover_turn_in_flight"));
    assert.ok(refusedLine, "the refusal reached the operator log");
    assert.match(refusedLine, /路由与交接记录未变/);
    assert.match(refusedLine, /本次停止：切断 1 回合，其后拒答 1 来源，经排空送达 0；累计标为未服务 0 来源（含此前撤回）/);
    // The panel names the same, beside the route's status — and the lane's
    // refusal stays visible for its lifetime as refusedBeforeStart.
    const snapshot = await a.snapshot();
    assert.deepEqual(snapshot.ownerPilotClaudeRouting, {
      projectId: "p", status: "composed", interrupted: 1, refused: 1, refusedBeforeStart: 1,
    });
    // The route serves on: the third source's turn — the one that kept the
    // chain busy past the bound — answers once the gate opens; the cut and
    // refused sources stay answered by nobody. What the owner heard in full
    // while the withdrawal refused: the cut turn's "processing" sentence,
    // its blocked settlement sentence, the refused source's one fixed
    // sentence, the third turn's own "processing" sentence, and only then
    // the third source's reply. Each notice uuid is the route's
    // deterministic per-source dedupe key: sha256 of
    // kind:projectId:sourceKey, 32 hex; the reply's uuid is its own random
    // delivery attempt id.
    h.openModel();
    await eventually(() => h.sends.length === 5, "the third source's reply after the four notices", 120000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.requests, 2, "one request for the cut turn, one for the served one");
    assert.deepEqual(
      h.sends.map((s) => s.request.data),
      [
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【执行中】已收到，正在处理。" }),
          uuid: "fb3118c3ccdcb2122c27bcc9d031c812",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。" }),
          uuid: "7575efafc3a125f4f83a689560023b22",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。" }),
          uuid: "eabad46bfdb3d84cbf7ed39056aa9397",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "【执行中】已收到，正在处理。" }),
          uuid: "2e387eef72fb8f009d69e4e7f07a055d",
        },
        {
          receive_id: "oc_dm",
          msg_type: "text",
          content: JSON.stringify({ text: "stored WORD-w9z\n\n【IDLE】" }),
          uuid: h.sends[4].request.data.uuid,
        },
      ],
    );
    const served = await a.snapshot();
    assert.equal(served.ownerPilotClaudeRouting.interrupted, 1, "the cut turn is still this stop's to account");
    assert.equal(served.ownerPilotClaudeRouting.refused, 1);
  },
);

// The pre-check's two moments against a turn in flight. A withdrawal that
// refuses before anything is stopped must not cut the turn off (the refused
// withdrawal of a route whose reply ended unknown used to stop the session
// first and leave the cut turn unsettled, uncounted and unnamed): the
// read-only check runs at once, and a send that ended unknown during the
// wait is caught after it — each naming the unknown delivery and the turns
// it leaves as it found them, with their ledger status.
test(
  "WX5, a reply whose send ended unknown and a turn in flight at the withdrawal: the withdrawal refuses at once — before any wait and before anything is stopped — with claude_handover_send_unconfirmed, naming the unknown delivery and the turn in flight with its ledger status as the one it leaves unsettled; the record stays, the turn completes on its own and its reply is sent, the launch stays active, and a second withdrawal refuses the same way",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_wx5x", "Remember WORD-wx5x. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_wx5y", "Remember WORD-wx5y. Reply OK.", { createdAt: fresh() + 5000 });
    const a = await h.activate({ p: [s1, s2] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    // The first turn completes; its send ends unknown.
    h.failRest();
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1 && h.sends[0].failed, "the failed send", 120000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.requests, 1);
    // The second turn is in flight: the model holds its reply. Its
    // acknowledgement settled on the durable receipt; the run is awaited
    // through the gated model request below.
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 2, "the gated model request", 120000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.sends.length, 1);
    // The withdrawal refuses at once: nothing is stopped, the turn in flight
    // runs on. The refusal names the unknown delivery and the turn it leaves
    // unsettled, with the status the ledger holds for it.
    const startedAt = Date.now();
    await assert.rejects(a.withdraw(), (error) => {
      assert.equal(error.code, "claude_handover_send_unconfirmed");
      assert.equal(error.unknown, 1);
      assert.deepEqual(
        error.unconfirmed.map((r) => [r.sourceKey, r.attemptId, r.state]),
        [["om_wx5x", h.sends[0].request.data.uuid, "uncertain"]],
      );
      assert.deepEqual(error.unsettled, [
        { turnId: error.unsettled[0].turnId, kind: "interrupted", sourceKey: "om_wx5y", status: "submitting" },
      ]);
      return true;
    });
    const elapsed = Date.now() - startedAt;
    t.diagnostic("a withdrawal refused by a standing unknown delivery resolved in " + elapsed + " ms");
    assert.ok(elapsed < 29_000, "refused without the bound: " + elapsed);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    assert.equal(a.runtime.claudeTargetHeld("p"), false);
    assert.equal(h.requests, 2);
    assert.equal(h.sends.length, 1);
    let live = await h.ledger();
    // One session serves both turns; nothing stopped it.
    assert.deepEqual(live.launches, ["active"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed", "submitting"]);
    assert.deepEqual(live.receipts.map((r) => r.state), ["uncertain"]);
    assert.deepEqual(await h.settled(), []);
    assert.deepEqual(withdrawalDiagnostics(h), [
      `[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_wx5x（尝试 ${h.sends[0].request.data.uuid}，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本；本次未结清轮次 1：om_wx5y（轮次状态 submitting），保持保护直到对账。`,
    ]);
    const refused = await a.snapshot();
    assert.deepEqual(refused.ownerPilotClaudeRouting, { projectId: "p", status: "composed", unconfirmed: 1 });
    assert.equal(refused.ownerPilotClaudeHandover.projectId, "p");
    assert.equal(refused.ownerPilotStartAvailable, false);
    // The turn in flight completes on its own: its reply is sent and
    // receipted; the route serves on.
    h.openModel();
    await eventually(() => h.sends.length === 2, "the in-flight turn's reply", 120000);
    await h.acked(a.p, 2);
    assert.equal(h.sends[1].failed, undefined);
    // Same session, same memory: the fake model's first word again.
    assert.equal(JSON.parse(h.sends[1].request.data.content).text, "stored WORD-wx5x\n\n【IDLE】");
    await eventually(
      async () => {
        const l = await h.ledger();
        return (
          l.turns.map((x) => x.status).join() === "completed,completed" &&
          l.receipts.map((r) => r.state).join() === "uncertain,sent"
        );
      },
      "the in-flight turn's completion and receipt",
      120000,
    );
    live = await h.ledger();
    assert.deepEqual(live.turns.map((x) => x.status), ["completed", "completed"]);
    assert.deepEqual(live.receipts.map((r) => r.state), ["uncertain", "sent"]);
    assert.deepEqual(live.launches, ["active"]);
    assert.deepEqual(await h.settled(), []);
    // A second withdrawal refuses the same way, at once, stopping nothing.
    await assert.rejects(a.withdraw(), { code: "claude_handover_send_unconfirmed", unknown: 1 });
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    assert.equal(a.runtime.claudeTargetHeld("p"), false);
    live = await h.ledger();
    assert.deepEqual(live.launches, ["active"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed", "completed"]);
    assert.deepEqual(await h.settled(), []);
    assert.equal(h.sends.length, 2);
    assert.equal(h.requests, 2);
    // One diagnostic per refusal: the second names the same delivery, and no
    // unsettled turn — the turn the first refusal left in flight completed.
    assert.equal(withdrawalDiagnostics(h).length, 2);
    assert.equal(
      withdrawalDiagnostics(h)[1],
      `[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_wx5x（尝试 ${h.sends[0].request.data.uuid}，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本。`,
    );
  },
);

test(
  "WX6, a turn in flight at the withdrawal whose reply's send ends unknown during the wait: the withdrawal refuses once the turn ended — with claude_handover_send_unconfirmed, the send that ended unknown named by source, attempt and state, nothing else unsettled, nothing stopped — the record stays, the route serves on, and a second withdrawal refuses at once",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_wx6x", "Remember WORD-wx6x. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [s1] });
    t.after(async () => {
      await a.plugin.close();
      await h.close();
    });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.failRest();
    h.gateModel();
    h.release(a.p);
    await eventually(() => h.requests === 1, "the gated model request", 120000);
    const startedAt = Date.now();
    const withdrawing = a.withdraw();
    assert.equal(a.runtime.claudeTargetHeld("p"), true);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(h.sends.length, 0);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    // The turn completes within the bound; its send ends unknown.
    h.openModel();
    await assert.rejects(withdrawing, (error) => {
      assert.equal(error.code, "claude_handover_send_unconfirmed");
      assert.equal(error.unknown, 1);
      assert.deepEqual(
        error.unconfirmed.map((r) => [r.sourceKey, r.attemptId, r.state]),
        [["om_wx6x", h.sends[0].request.data.uuid, "uncertain"]],
      );
      assert.deepEqual(error.unsettled, []);
      return true;
    });
    const elapsed = Date.now() - startedAt;
    t.diagnostic("a withdrawal that caught an unknown send during the wait resolved in " + elapsed + " ms");
    assert.ok(elapsed < 29_000, "the wait ended with the turn, not with the bound: " + elapsed);
    await h.acked(a.p, 1);
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    assert.equal(a.runtime.claudeTargetHeld("p"), false);
    assert.equal(h.requests, 1);
    assert.equal(h.sends.length, 1);
    let live = await h.ledger();
    assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(live.receipts.map((r) => [r.state, r.attemptId]), [
      ["uncertain", h.sends[0].request.data.uuid],
    ]);
    assert.deepEqual(live.launches, ["active"]);
    assert.deepEqual(await h.settled(), []);
    assert.deepEqual(withdrawalDiagnostics(h), [
      `[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理；未知投递 1：来源 om_wx6x（尝试 ${h.sends[0].request.data.uuid}，状态 uncertain）；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本。`,
    ]);
    const refused = await a.snapshot();
    assert.deepEqual(refused.ownerPilotClaudeRouting, { projectId: "p", status: "composed", unconfirmed: 1 });
    // A second withdrawal refuses the same way, at once.
    const againAt = Date.now();
    await assert.rejects(a.withdraw(), { code: "claude_handover_send_unconfirmed", unknown: 1 });
    assert.ok(Date.now() - againAt < 29_000, "refused without the bound");
    assert.equal((await h.persisted()).handovers[0].withdrawnAt, undefined);
    live = await h.ledger();
    assert.deepEqual(live.launches, ["active"]);
    assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
    assert.deepEqual(await h.settled(), []);
    assert.equal(h.sends.length, 1);
    assert.equal(h.requests, 1);
    assert.equal(withdrawalDiagnostics(h).length, 2);
  },
);

// The bound's own refusal (claude_handover_turn_in_flight: a turn still running
// after the stop) is pinned where a second source can be queued behind a
// gated turn, in test/claude-pilot-handoff.test.mjs. (This file's adapter
// settles each acknowledgement on the durable receipt, so a second source
// does reach the route while a turn is in flight here — W8 pins that; the
// gated-turn queue behind an in-flight turn needs the other adapter.)

// The shutdown's own window: the plugin closes while a trusted decision (K1)
// or withdrawal (K2) holds the target's boundary with a source waiting there.
// The decision's window is pinned by the test's queue hold as above; the
// withdrawal's record write is pinned the same way once its drain is done.
// What the closing instance owes is bounded: the handler refuses with the
// typed cleanup refusal, the held copy is never acknowledged, claimed, turned
// or sent, its receipt is refused explicitly, the boundary is released and the
// close resolves without any deadline. What is durable stays consistent: no
// half-decided record (K1), or the record in effect with its launch confirmed
// stopped (K2). The next activation completes the path: K1 decides again and
// serves the redelivered copy; K2 composes the route for the record in effect
// and serves the redelivered copy — the retired binding stopped its session
// without revoking the enrollment a later decision binds — then the withdrawal
// resolves, and a new decision after it serves its first source as well.
test(
  "K1, the plugin closing during the decision's hold: the decision refuses with the typed cleanup refusal (no record, no composition after the shutdown began), the held copy gets no acknowledgement, claim, turn or send and its receipt is refused explicitly, the close resolves without a deadline, and the next activation decides again and serves the redelivered copy exactly once",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const m1 = source("om_k1", "Remember WORD-k1. Reply OK.", { createdAt: fresh() });
    const a = await h.activate({ p: [m1] });
    const before = await a.snapshot();
    let queue, deciding, closing;
    try {
      queue = holdQueue(a.instance);
      deciding = a.decide();
      h.release(a.p);
      await eventually(() => h.arrivals.length === 1, "the held source at the descriptor");
      const [k1] = h.arrivals;
      assert.deepEqual([k1.projectId, k1.held], ["p", true]);
      // The close begins while the decision waits at the test's queue hold; the
      // hold is released only once the shutdown is in progress.
      const startedAt = Date.now();
      closing = a.plugin.close();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(k1.settledAt, undefined);
      queue.release();
      await assert.rejects(deciding, { code: "atomic_cleanup_unconfirmed" });
      await closing;
      const closedAfter = Date.now() - startedAt;
      // Bounded: no callback deadline or turn timeout was ever waited for.
      assert.ok(closedAfter < 10_000, "close resolved in " + closedAfter + " ms");
      await eventually(() => k1.settledAt !== undefined, "the held copy's refusal");
      // The held copy: refused explicitly, acknowledged by nobody, never a
      // claim, a turn, a model request or a send — and never the ordinary path.
      assert.equal(k1.error, "claude_handover_source_unconfirmed");
      assert.equal(Atomics.load(a.p, 4), 0);
      assert.equal(h.sends.length, 0);
      assert.equal(h.requests, 0);
      assert.equal(h.legacy.length, 0);
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      // Nothing was decided: no record, nothing in the route's ledger.
      assert.equal(await h.persisted(), undefined);
      assert.deepEqual(await h.ledger(), {
        claims: [], sessions: 0, turns: [], launches: [], receipts: [], fenced: [], unserved: [],
        dispatches: [],
      });
      // The next activation finds the site exactly as the first one did: the
      // same route state, no handover, the decision available.
      const b = await h.activate({ p: [m1] });
      const again = await b.snapshot();
      assert.deepEqual(again.ownerPilotClaudeRouting, before.ownerPilotClaudeRouting);
      assert.equal(again.ownerPilotClaudeHandover, undefined);
      assert.equal(again.ownerPilotStartAvailable, true);
      assert.deepEqual((await b.decide()).routing, { status: "composed" });
      h.release(b.p);
      await h.acked(b.p, 1);
      await eventually(() => h.sends.length === 1, "the redelivered copy's send");
      await new Promise((r) => setTimeout(r, 300));
      // The redelivered copy is the one service.
      assert.deepEqual(
        h.arrivals.map((x) => [x.messageId, x.held, x.status ?? x.error]),
        [["om_k1", true, "claude_handover_source_unconfirmed"], ["om_k1", false, "received"]],
      );
      assert.equal(h.requests, 1);
      assert.equal(h.sends.length, 1);
      assert.equal(h.applied.length, 0);
      const live = await h.ledger();
      assert.deepEqual(live.claims.map((x) => x.messageId), ["om_k1"]);
      assert.deepEqual(live.turns.map((x) => x.status), ["completed"]);
      assert.deepEqual(live.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
      assert.deepEqual(live.fenced, []);
      assert.equal((await b.snapshot()).ownerPilotStartAvailable, false);
    } finally {
      // Also on a failure: the held write must not stay pinned, or the plugin's
      // close (the fixture's own after hook closes it) would drain it forever;
      // the decision's own refusal is settled here, and the instance closes
      // before the harness's own cleanup.
      queue?.release();
      await Promise.allSettled([deciding, closing ?? a.plugin.close()]);
      await h.close();
    }
  },
);

test(
  "K2, the plugin closing during the withdrawal's hold, after the route served a turn: the withdrawal refuses with the typed cleanup refusal (the record stays in effect, the launch confirmed stopped), the held copy gets no acknowledgement, claim, turn or send and its receipt is refused explicitly, the close resolves without a deadline; the next activation composes the route for the record in effect and serves the redelivered copy exactly once, the withdrawal then resolves, and a new decision after it serves its first source too",
  { timeout: 240000, skip },
  async (t) => {
    const h = await open(t);
    const s1 = source("om_k2a", "Remember WORD-k2a. Reply OK.", { createdAt: fresh() });
    const s2 = source("om_k2b", "Remember WORD-k2b. Reply OK.", { createdAt: fresh() + 5000 });
    const s3 = source("om_k2c", "Remember WORD-k2c. Reply OK.", { createdAt: fresh() + 10000 });
    const a = await h.activate({ p: [s1, s2] });
    const decided = await a.decide();
    assert.deepEqual(decided.routing, { status: "composed" });
    h.release(a.p);
    await h.acked(a.p, 1);
    await eventually(() => h.sends.length === 1, "the served turn's send");
    await new Promise((r) => setTimeout(r, 300));
    // The withdrawal holds the boundary. Its drain (the served turn's launch)
    // is awaited here to its confirmed stop; what is left of the withdrawal is
    // its record write, which waits at the test's queue hold — the second
    // source waits at the boundary meanwhile. (A close arriving before the
    // drain is done fences that write before it is queued instead: the same
    // typed refusal and the same explicit refusal of the held copy follow,
    // observed by probe; this test pins the one interleaving.)
    let queue, withdrawing, closing;
    try {
      queue = holdQueue(a.instance);
      withdrawing = a.withdraw();
      h.release(a.p);
      await eventually(() => h.arrivals.length === 2, "the held source at the descriptor");
      const k2 = h.arrivals[1];
      assert.deepEqual([k2.messageId, k2.held], ["om_k2b", true]);
      await eventually(async () => (await h.ledger()).launches[0] === "stopped", "the withdrawal's drain");
      const startedAt = Date.now();
      closing = a.plugin.close();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(k2.settledAt, undefined);
      queue.release();
      await assert.rejects(withdrawing, { code: "atomic_cleanup_unconfirmed" });
      await closing;
      const closedAfter = Date.now() - startedAt;
      assert.ok(closedAfter < 10_000, "close resolved in " + closedAfter + " ms");
      await eventually(() => k2.settledAt !== undefined, "the held copy's refusal");
      // The held copy: refused explicitly, acknowledged by nobody, never a claim,
      // a turn, a model request or a send — and never the ordinary path.
      assert.equal(k2.error, "claude_handover_source_unconfirmed");
      assert.equal(Atomics.load(a.p, 4), 1);
      assert.equal(h.sends.length, 1);
      assert.equal(h.requests, 1);
      assert.equal(h.legacy.length, 0);
      assert.equal(a.runtime.claudeTargetHeld("p"), false);
      // The withdrawal changed nothing durable: the record stays in effect and
      // the served turn's launch is confirmed stopped by the close.
      const kept = await h.persisted();
      assert.equal(kept.handovers.length, 1);
      assert.equal(kept.handovers[0].withdrawnAt, undefined);
      const stopped = await h.ledger();
      assert.deepEqual(stopped.claims.map((x) => x.messageId), ["om_k2a"]);
      assert.deepEqual(stopped.turns.map((x) => x.status), ["completed"]);
      assert.deepEqual(stopped.launches, ["stopped"]);
      assert.deepEqual(stopped.receipts.map((r) => [r.state, r.externalId]), [["sent", "om_out1"]]);
      // The next activation composes the route for the record in effect, and the
      // redelivered copy is the one service: the enrollment the retired binding
      // stopped is the one this route binds.
      const b = await h.activate({ p: [s2, s3] });
      const resumed = await b.snapshot();
      assert.deepEqual(resumed.ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
      assert.deepEqual(resumed.ownerPilotClaudeHandover, {
        projectId: "p", decidedAt: decided.decidedAt, notBefore: decided.notBefore,
      });
      assert.equal(resumed.ownerPilotStartAvailable, false);
      h.release(b.p);
      await h.acked(b.p, 1);
      await eventually(() => h.sends.length === 2, "the redelivered copy's send");
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(
        h.arrivals.slice(2).map((x) => [x.messageId, x.held, x.status ?? x.error]),
        [["om_k2b", false, "received"]],
      );
      assert.equal(h.requests, 2);
      const served = await h.ledger();
      assert.deepEqual(served.claims.map((x) => x.messageId), ["om_k2a", "om_k2b"]);
      assert.deepEqual(served.turns.map((x) => x.status), ["completed", "completed"]);
      assert.deepEqual([...served.launches].sort(), ["active", "stopped"]);
      // The withdrawal resolves through this route, and the record says so.
      const withdrawn = await b.withdraw();
      assert.ok(withdrawn.withdrawnAt >= decided.decidedAt);
      assert.equal((await h.persisted()).handovers[0].withdrawnAt, withdrawn.withdrawnAt);
      assert.deepEqual((await h.ledger()).launches, ["stopped", "stopped"]);
      assert.equal((await b.snapshot()).ownerPilotStartAvailable, true);
      // A new decision composes its route, and its first source is served: the
      // withdrawn binding's enrollment was stopped, not revoked.
      const second = await b.decide();
      assert.ok(second.decidedAt > decided.decidedAt);
      assert.deepEqual(second.routing, { status: "composed" });
      h.release(b.p);
      await h.acked(b.p, 2);
      await eventually(() => h.sends.length === 3, "the third source's send");
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(
        h.arrivals.slice(3).map((x) => [x.messageId, x.held, x.status ?? x.error]),
        [["om_k2c", false, "received"]],
      );
      assert.equal(h.requests, 3);
      assert.equal(h.applied.length, 0);
      const after = await h.ledger();
      assert.deepEqual(after.claims.map((x) => x.messageId), ["om_k2a", "om_k2b", "om_k2c"]);
      assert.deepEqual(after.turns.map((x) => x.status), ["completed", "completed", "completed"]);
      assert.deepEqual(
        (await h.persisted()).handovers.map((x) => x.withdrawnAt !== undefined),
        [true, false],
      );
    } finally {
      // Also on a failure: as in K1 — the held write is released first, the
      // withdrawal's own refusal is settled here, and the instance closes
      // before the harness's own cleanup.
      queue?.release();
      await Promise.allSettled([withdrawing, closing ?? a.plugin.close()]);
      await h.close();
    }
  },
);
