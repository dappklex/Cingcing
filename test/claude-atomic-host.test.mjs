// Production-shaped composition for the Claude private-chat route: the atomic
// entry (createAtomicPlugin) from a bundle built like the release pair
// (scripts/release/bundle-owner-pair.mjs: bundle, node22, esm, the route kept
// as a runtime import beside main.mjs), the real Claude Code 2.1.81 CLI against
// the isolated loopback model, and the isolated Feishu stand-in. Nothing here
// reaches the live gateway, Feishu or a host.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { createProject } from "../src/core.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// The release pair's own bundling: same target, format and banner as
// scripts/release/bundle-owner-pair.mjs, so the route is reached the same way.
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
const selection = (proj, prof) => ({ projects: [proj], profile: prof });
const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const other = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };

async function packageOwnedHost(out) {
  // A staged candidate (npm run build copied into rollback/candidate, then
  // bundleOwnerPair) may be named: its own sidecar is then used unchanged.
  const candidate = process.env.CINGCING_CLAUDE_ATOMIC_CANDIDATE;
  // The route's private Context worker is resolved beside the route module,
  // exactly as the staged candidate carries both beside main.mjs.
  for (const [name, entryPoint] of [
    ["managed-claude-routing.mjs", "src/managed-claude-routing.mjs"],
    ["context-worker.mjs", "src/context-worker.mjs"],
  ]) {
    const outfile = join(out, name);
    if (candidate) await copyFile(join(candidate, name), outfile);
    else await build({ ...release, target: "node24", entryPoints: [entryPoint], outfile });
  }
  const entry = join(out, "main.mjs");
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
  // The route stays a runtime import beside the entry; it is never inlined.
  const text = await readFile(entry, "utf8");
  assert.match(text, /managed-claude-routing\.mjs/);
  assert.doesNotMatch(text, /Claude private-chat bindings required/);
  assert.match(await readFile(join(out, "managed-claude-routing.mjs"), "utf8"), /Claude private-chat bindings required/);
  return pathToFileURL(entry).href;
}

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// One isolated site for the whole file: every activation reuses the same
// state directory and ledgers, as a candidate and its fallback would.
const cleanups = [];
let site;
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function harness() {
  if (site) return site;
  const base = await realpath(
    await mkdtemp(join(tmpdir(), "claude-atomic-host-")),
  );
  const out = join(base, "package");
  await mkdir(out);
  const entry = await packageOwnedHost(out);
  const composition = await import(entry);
  const model = await localModel((body) => {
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
    gates = [],
    steps = [];
  // The ordinary entry's Feishu stand-in: in-process handlers per application
  // (no Worker), the same isolated REST recorder for sends.
  const ordinaryHandlers = new Map(),
    ordinaryResults = new Map();
  let ordinaryConnections = 0;
  const ordinarySdk = {
    AppType: { SelfBuild: 0 },
    EventDispatcher: class {
      register(map) {
        this.handlers = map;
        return this;
      }
    },
    Client: class {
      constructor() {
        this.request = async () => ({ code: 0, bot: { open_id: "FAKE-BOT" } });
        this.im = {
          message: {
            create: async (request) => {
              outbound.push(request);
              return { code: 0, data: { message_id: "om_out" + outbound.length } };
            },
          },
        };
      }
    },
    WSClient: class {
      constructor(options) {
        this.options = options;
      }
      async start({ eventDispatcher }) {
        ordinaryHandlers.set(this.options.appId, eventDispatcher.handlers);
        ordinaryConnections++;
        this.options.onReady();
      }
      close() {}
    },
  };
  const f = await fixture(
    { after: (fn) => cleanups.push(fn) },
    {
      base,
      composition,
      wsFixture(n) {
        return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
      },
      onRestClient(client) {
        client.im.message.create = async (request) => {
          outbound.push(request);
          return { code: 0, data: { message_id: "om_out" + outbound.length } };
        };
      },
    },
  );
  // Runs before the fixture's own teardown (registered first, run last).
  cleanups.push(async () => {
    await model.close();
  });
  const store = await f.seed();
  const otherWorkspace = join(base, "workspace-q");
  await mkdir(otherWorkspace);
  await store.transact((s) => {
    // An ordinary project with the fixture's own terminal shape, already
    // introduced like the registered one: only Feishu sources reach its terminal.
    s.projects.push(
      createProject({
        id: "q",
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
  const ledger = async () => {
    const file = join(f.domain.actualRoot, "managed-claude.sqlite");
    // Before any activation composed the route, the ledger does not exist.
    if (!existsSync(file))
      return { claims: [], sessions: 0, turns: [], launches: [], receipts: [] };
    const db = new DatabaseSync(file, {
      readOnly: true,
    });
    // SQLite rows have a null prototype; compare plain objects.
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    try {
      return {
        claims: rows(
          "SELECT project, message_id AS messageId FROM claude_dm_sources ORDER BY claimed_at",
        ),
        sessions: rows("SELECT count(*) AS n FROM owned_sessions")[0].n,
        turns: rows(
          "SELECT status, input_seq AS seq FROM managed_turns ORDER BY input_seq",
        ),
        launches: rows("SELECT state FROM managed_launches ORDER BY id").map((r) => r.state),
        // The original sender's durable receipt: one attempt, the external
        // receipt id it persisted, and the outbound row it settles.
        receipts: rows(
          `SELECT y.external_message_id AS externalId, y.state, y.attempt_id AS attemptId, o.seq
           FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id ORDER BY o.seq`,
        ),
      };
    } finally {
      db.close();
    }
  };
  const diagReplacer = (k, v) =>
    typeof v === "string" && v.length > 160 ? v.slice(0, 160) + "…" : v;
  const diag = async () => {
    const file = join(f.domain.actualRoot, "managed-claude.sqlite");
    const db = existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : null;
    const out = { gates: gates.slice(-2).map((g) => Array.from(g).slice(0, 16)), outbound: outbound.length, requests: model.requests.length, legacy: legacy.map((l) => l.text.slice(0, 60)), resources: process.getActiveResourcesInfo(), workers: f.counts.workers,
      projects: (f.handle?.store?.snapshot()?.projects ?? []).map((p) => ({ id: p.id, status: p.status, connectionStatus: p.connectionStatus, lastError: p.lastError, transport: p.componentHealth?.transport, ingress: p.componentHealth?.ingress })),
      worker: f.handle?.store?.snapshot()?.worker, hosts: f.hosts.length };
    try {
      if (!db) return out;
      for (const t of ["claude_dm_sources", "managed_turns", "managed_launches", "managed_dispatches", "managed_processes", "managed_enrollments", "managed_enrollment_lifecycle", "managed_workspace_reservations", "managed_outbox", "owned_sessions"]) {
        try { out[t] = db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r })).slice(0, 4); } catch (e) { out[t] = "ERR " + e.message; }
      }
    } finally { db?.close(); }
    return out;
  };
  site = Object.freeze({
    model,
    outbound,
    ledger,
    get legacy() {
      return legacy;
    },
    // Inputs the ordinary path applied for a Feishu source. The startup owner
    // prompt of a project never introduced before is not a source.
    get applied() {
      return legacy.filter((l) => /"text":"/.test(l.text));
    },
    get requests() {
      return model.requests.length;
    },
    get stateDir() {
      return f.domain.actualRoot;
    },
    async activate(
      claude,
      { p: pSteps = [], q: qSteps = [], ordinary = false, selectionFile } = {},
    ) {
      // Each activation connects the two active projects in order; the stand-in
      // gives every connection its own gate. A Worker clones its data at start,
      // so every step a connection may deliver is declared here and emit()
      // only releases them in order.
      gates.push(
        new Int32Array(new SharedArrayBuffer(64)),
        new Int32Array(new SharedArrayBuffer(64)),
      );
      steps.push(pSteps, qSteps);
      const before = f.callbacks.length,
        ordinaryBefore = ordinaryConnections;
      const orca = {
        async workspaces() {
          return [];
        },
        async send(project, text) {
          legacy.push({ terminal: project.terminalHandle, text });
          return { status: "input_accepted" };
        },
      };
      // The ordinary entry is the paired fallback's own path: it takes the
      // state directory as an option and reads its selection file from there.
      const stateDir = f.domain.actualRoot;
      if (selectionFile)
        await writeFile(
          join(stateDir, "claude-routing.json"),
          JSON.stringify(selectionFile),
          { mode: 0o600 },
        );
      const plugin = ordinary
        ? await composition.activatePlugin(f.host, {
            stateDirectory: stateDir,
            // The ordinary entry's own connection shape (an in-process Feishu
            // stand-in, as in test/claude-routing-entry.test.mjs); the ingress
            // disposition of each delivered event is kept per application.
            connectionFactory: (config) =>
              new FeishuConnection({
                ...config,
                sdk: ordinarySdk,
                onMessage(event, context) {
                  const settled = config.onMessage(event, context);
                  ordinaryResults.set(config.appId, settled);
                  return settled;
                },
              }),
            native: null,
            orca,
            ...(claude ? { claudeRouting: claude } : {}),
          })
        : composition.createAtomicPlugin(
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
            { native: null, orca },
          );
      f.handle = plugin;
      const instance = plugin.ready ? await plugin.ready : plugin;
      await instance.recovery;
      if (ordinary) {
        await eventually(
          () => ordinaryConnections >= ordinaryBefore + 2,
          "both ordinary connections",
        );
      } else {
        await eventually(() => f.callbacks.length >= before + 2, "both connections");
        assert.equal(f.callbacks[before].appId, target.appId);
        assert.equal(f.callbacks[before + 1].appId, other.appId);
      }
      const p = gates[gates.length - 2],
        q = gates[gates.length - 1];
      return {
        plugin,
        instance,
        // Only the ordinary entry takes the worker lock in the state directory.
        lock: ordinary ? join(stateDir, "worker.lock") : null,
        // Step numbers are 1-based. The acknowledgement proves the ingress
        // callback settled, whatever it decided.
        async emit(projectId, step) {
          if (ordinary) {
            // The ordinary entry's ingress disposition is the protocol result
            // itself ({ status }); the settled turn is observed elsewhere.
            const appId = projectId === "p" ? target.appId : other.appId;
            const raw = (projectId === "p" ? pSteps : qSteps)[step - 1];
            const handler = ordinaryHandlers.get(appId)?.["im.message.receive_v1"];
            assert.ok(handler, projectId + " ordinary connection");
            ordinaryResults.delete(appId);
            void handler(raw, {});
            await Promise.resolve();
            const settled = ordinaryResults.get(appId);
            assert.ok(settled, projectId + " ingress " + step + " settled");
            return settled;
          }
          const gate = projectId === "p" ? p : q;
          Atomics.add(gate, 0, 1);
          Atomics.notify(gate, 0);
          try {
            await eventually(
              () => Atomics.load(gate, 4) === step,
              projectId + " ingress " + step + " acknowledgement",
              90000,
            );
          } catch (error) {
            console.error("DIAG", JSON.stringify(await diag(), diagReplacer));
            throw error;
          }
        },
      };
    },
  });
  return site;
}
// Every activation is closed before the test ends, so a failed assertion in
// one test cannot leave the site's owner busy for the next one.
async function withActivation(h, claude, steps, run) {
  const a = await h.activate(claude, steps);
  try {
    return await run(a);
  } finally {
    await a.plugin.close();
  }
}
const first = privateEventFor("om_atomic1", "Remember WORD-atomic1. Reply OK.");
const second = privateEventFor("om_atomic2", "Return the remembered word");
const otherEvent = (messageId) =>
  privateEventFor(messageId, "ordinary private request " + messageId, {
    chat: "oc_other",
    actor: other.ownerId,
  });

test(
  "packaged atomic host serves the selected private chat through the real Claude CLI for two turns while an ordinary project keeps its terminal",
  { timeout: 180000, skip },
  async () => {
    const h = await harness();
    await withActivation(
      h,
      selection(target, profile(claudeExecutable, h.model.endpoint)),
      { p: [first, second, first], q: [otherEvent("om_other1")] },
      async (a) => {
        await a.emit("p", 1);
        await eventually(() => h.outbound.length === 1, "first receipt", 60000);
        assert.equal(h.outbound[0].data.receive_id, "oc_dm");
        assert.equal(h.outbound[0].params.receive_id_type, "chat_id");
        assert.equal(JSON.parse(h.outbound[0].data.content).text, "stored WORD-atomic1");
        await a.emit("p", 2);
        await eventually(() => h.outbound.length === 2, "second receipt", 60000);
        assert.equal(JSON.parse(h.outbound[1].data.content).text, "recalled WORD-atomic1");
        assert.equal(h.requests, 2);
        // Each ACK proves an ingress callback settled; the ledger proves the
        // same sources reached terminal turns and the original sender durably
        // recorded each external receipt under its single attempt id.
        const live = await h.ledger();
        assert.deepEqual(
          live.claims.map((c) => c.messageId),
          ["om_atomic1", "om_atomic2"],
        );
        assert.equal(live.sessions, 1);
        assert.deepEqual(live.turns.map((t) => t.status), ["completed", "completed"]);
        assert.deepEqual(live.launches, ["active"]);
        assert.deepEqual(
          live.receipts.map((r) => [r.seq, r.state, r.externalId]),
          [[1, "sent", "om_out1"], [2, "sent", "om_out2"]],
        );
        assert.deepEqual(
          live.receipts.map((r) => r.attemptId),
          h.outbound.map((o) => o.data.uuid),
        );
        // A redelivery of the first source is a duplicate forever: its ingress
        // callback settles (ACK) without another turn, send or receipt.
        await a.emit("p", 3);
        assert.equal(h.outbound.length, 2);
        assert.equal(h.requests, 2);
        assert.deepEqual(await h.ledger(), live);
        assert.deepEqual(h.applied, []);
        // The ordinary project keeps the ordinary path and its original terminal.
        await a.emit("q", 1);
        assert.equal(h.applied.length, 1);
        assert.equal(h.applied[0].terminal, "tq");
        assert.match(h.applied[0].text, /"text":"ordinary private request om_other1"/);
        assert.equal(h.outbound.length, 2);
        assert.deepEqual((await h.ledger()).receipts, live.receipts);
      },
    );
    assert.deepEqual((await h.ledger()).launches, ["stopped"]);
  },
);

test(
  "packaged atomic host suspends only a misselected project (old and new sources never reach the old terminal, ordinary projects still send); an unreadable proposal is refused as a whole and only old claims stay denied",
  { timeout: 120000, skip },
  async () => {
    const h = await harness();
    const claimsBefore = (await h.ledger()).claims.length;
    const requestsBefore = h.requests;
    const outboundBefore = h.outbound.length;
    const legacyBefore = h.applied.length;
    // A profile that is not a Claude profile: the whole site still activates.
    await withActivation(
      h,
      selection(target, {
        ...profile(claudeExecutable, "http://127.0.0.1:9"),
        provider: "codex",
      }),
      {
        p: [first, privateEventFor("om_atomic3", "new source while suspended")],
        q: [otherEvent("om_other2")],
      },
      async (a) => {
        await a.emit("p", 1);
        await a.emit("p", 2);
        await a.emit("q", 1);
        assert.deepEqual(
          h.applied.slice(legacyBefore).map((l) => l.terminal),
          ["tq"],
        );
        // p was occupied by this ledger's earlier turns: the refusal is visible
        // to its owner once per worker lifetime, in the owner's own chat, and
        // nothing reaches the model.
        const notices = h.outbound.slice(outboundBefore);
        assert.equal(notices.length, 1);
        assert.equal(notices[0].data.receive_id, "oc_dm");
        assert.equal(notices[0].params.receive_id_type, "chat_id");
        assert.match(JSON.parse(notices[0].data.content).text, /Claude 私聊路由已暂停/);
        assert.equal(h.requests, requestsBefore);
        assert.equal((await h.ledger()).claims.length, claimsBefore);
      },
    );
    // A structured proposal whose binding carries a wrong owner identity: only
    // that verifiable target is suspended from the same ledger; the ordinary
    // project keeps serving and the old claim stays denied.
    const appliedBeforeSecond = h.applied.length;
    const secondClaimed = (await h.ledger()).claims.some((c) => c.messageId === "om_atomic2");
    await withActivation(
      h,
      {
        projects: [
          { projectId: "p", ownerId: "FAKE-OWNER-OTHER", appId: "FAKE-APP" },
        ],
        profile: profile(claudeExecutable, h.model.endpoint),
      },
      {
        p: [
          privateEventFor("om_atomic4", "new source under a wrong-owner proposal"),
          second,
        ],
        q: [otherEvent("om_other4")],
      },
      async (b) => {
        await b.emit("p", 1);
        await b.emit("p", 2);
        await b.emit("q", 1);
        // Both new and formerly claimed sources of p are suspended (p is the
        // verifiable target); only the ordinary project's source is applied.
        // A new worker lifetime tells the owner once more.
        assert.equal(h.applied.length, appliedBeforeSecond + 1);
        assert.equal(h.applied.at(-1).terminal, "tq");
        assert.equal(h.outbound.length, outboundBefore + 2);
        assert.equal(h.outbound.at(-1).data.receive_id, "oc_dm");
        assert.match(JSON.parse(h.outbound.at(-1).data.content).text, /Claude 私聊路由已暂停/);
        assert.equal(h.requests, requestsBefore);
      },
    );
    // An unreadable proposal (no verifiable target) is refused as a whole: the
    // optional route is not composed, no project is suspended, only the
    // ledger's old claims stay denied and genuinely new sources go ordinary.
    const appliedBeforeThird = h.applied.length;
    await withActivation(
      h,
      { projects: "p", profile: profile(claudeExecutable, h.model.endpoint) },
      { p: [privateEventFor("om_atomic7", "new source under an unreadable proposal"), second] },
      async (c) => {
        await c.emit("p", 1);
        await c.emit("p", 2);
        // om_atomic7 is genuinely new; om_atomic2 only when never claimed.
        const applied = h.applied.slice(appliedBeforeThird);
        assert.deepEqual(applied.map((l) => l.terminal), secondClaimed ? ["t"] : ["t", "t"]);
        assert.match(applied[0].text, /"text":"new source under an unreadable proposal"/);
        // No verifiable target, no suspension, no notice.
        assert.equal(h.outbound.length, outboundBefore + 2);
        assert.equal(h.requests, requestsBefore);
        assert.equal((await h.ledger()).claims.length, claimsBefore);
      },
    );
  },
);

test(
  "packaged atomic host without a Claude selection keeps the same ledger's residual claims: old sources stay denied, new ones take the ordinary path",
  { timeout: 120000, skip },
  async () => {
    const h = await harness();
    const legacyBefore = h.applied.length;
    const outboundBefore = h.outbound.length;
    // Sources this ledger already claimed earlier stay denied; only a source
    // never claimed anywhere is new. (Running this file alone claims none.)
    const claimedBefore = new Set((await h.ledger()).claims.map((c) => c.messageId));
    await withActivation(
      h,
      null,
      {
        p: [
          first,
          privateEventFor("om_atomic3", "new source while suspended"),
          privateEventFor("om_atomic5", "ordinary again"),
        ],
        q: [otherEvent("om_other3")],
      },
      async (a) => {
        await a.emit("p", 1);
        await a.emit("p", 2);
        const oldApplied = ["om_atomic1", "om_atomic3"].filter((m) => !claimedBefore.has(m)).length;
        assert.equal(h.applied.length, legacyBefore + oldApplied);
        assert.deepEqual(
          h.applied.slice(legacyBefore).map((l) => l.terminal),
          Array(oldApplied).fill("t"),
        );
        await a.emit("p", 3);
        await a.emit("q", 1);
        assert.deepEqual(
          h.applied.slice(legacyBefore + oldApplied).map((l) => l.terminal),
          ["t", "tq"],
        );
        assert.equal(h.requests, claimedBefore.has("om_atomic1") ? 2 : 0);
        // Without a proposal nothing is suspended: no notice, no receipt.
        assert.equal(h.outbound.length, outboundBefore);
      },
    );
  },
);

test(
  "packaged atomic host with the selection switched to another project denies the former target's old sources from the same ledger",
  { timeout: 120000, skip },
  async () => {
    const h = await harness();
    const legacyBefore = h.applied.length;
    // Whether om_atomic2 is an old claimed source depends on the earlier tests
    // of this file (running alone claims nothing).
    const secondClaimed = (await h.ledger()).claims.some((c) => c.messageId === "om_atomic2");
    await withActivation(
      h,
      selection(other, profile(claudeExecutable, h.model.endpoint)),
      { p: [second, privateEventFor("om_atomic6", "ordinary after switch")] },
      async (a) => {
        await a.emit("p", 1);
        assert.equal(h.applied.length, legacyBefore + (secondClaimed ? 0 : 1));
        // Switched away: the former target is an ordinary project again.
        await a.emit("p", 2);
        assert.equal(h.applied.length, legacyBefore + (secondClaimed ? 1 : 2));
        assert.equal(h.applied.at(-1).terminal, "t");
        assert.equal(h.requests, secondClaimed ? 2 : 0);
      },
    );
  },
);

test(
  "paired deactivation on one site: after the atomic candidate closes, the ordinary entry (the fallback's own path) keeps both ledgers, denies the old claims and serves new sources ordinarily; a leftover selection file is honoured by the ordinary entry (current inheritance fact, to be changed by the fallback work)",
  { timeout: 240000, skip },
  async () => {
    const h = await harness();
    const claimedFirst = privateEventFor("om_atomic8", "Remember WORD-atomic8. Reply OK.");
    const claimedSecond = privateEventFor("om_atomic9", "Return the remembered word");
    const before = await h.ledger();
    const requestsBefore = h.requests,
      outboundBefore = h.outbound.length,
      legacyBefore = h.applied.length;
    // A: the candidate claims two sources of the owner's private chat through
    // the Claude route of the same state directory.
    await withActivation(
      h,
      selection(target, profile(claudeExecutable, h.model.endpoint)),
      { p: [claimedFirst, claimedSecond] },
      async (a) => {
        await a.emit("p", 1);
        await eventually(() => h.outbound.length === outboundBefore + 1, "first receipt", 60000);
        assert.equal(JSON.parse(h.outbound.at(-1).data.content).text, "stored WORD-atomic8");
        await a.emit("p", 2);
        await eventually(() => h.outbound.length === outboundBefore + 2, "second receipt", 60000);
        assert.equal(JSON.parse(h.outbound.at(-1).data.content).text, "recalled WORD-atomic8");
        assert.equal(h.requests, requestsBefore + 2);
        assert.equal(h.applied.length, legacyBefore);
      },
    );
    const claimed = await h.ledger();
    assert.deepEqual(
      claimed.claims.slice(before.claims.length).map((c) => c.messageId),
      ["om_atomic8", "om_atomic9"],
    );
    assert.equal(claimed.sessions, before.sessions + 1);
    assert.deepEqual(
      claimed.turns.slice(before.turns.length).map((t) => t.status),
      ["completed", "completed"],
    );
    // The candidate's launch is stopped by its own close, before any fallback.
    assert.deepEqual(claimed.launches.slice(before.launches.length), ["stopped"]);
    assert.deepEqual(
      claimed.receipts.slice(before.receipts.length).map((r) => [r.state, r.externalId]),
      [
        ["sent", "om_out" + (outboundBefore + 1)],
        ["sent", "om_out" + (outboundBefore + 2)],
      ],
    );
    // This site starts no Context process, so its core ledger is state.json
    // (conversations.sqlite is created only by that process); the Claude ledger
    // is beside it in the same state directory.
    assert.equal(existsSync(join(h.stateDir, "state.json")), true);
    assert.equal(existsSync(join(h.stateDir, "managed-claude.sqlite")), true);
    // B: the ordinary entry on the same state directory without a selection
    // file. It holds the worker lock (the atomic entry never does), keeps the
    // claimed source denied, and serves a genuinely new source and the
    // ordinary project through the ordinary path; both ledgers are unchanged.
    await withActivation(
      h,
      null,
      {
        ordinary: true,
        p: [claimedFirst, privateEventFor("om_atomic10", "ordinary after rollback")],
        q: [otherEvent("om_other5")],
      },
      async (b) => {
        assert.equal(existsSync(b.lock), true);
        // The ordinary entry's ingress disposition is the protocol result: the
        // redelivered claimed source is ignored (never applied, never a turn),
        // a genuinely new source and the ordinary project are received.
        assert.deepEqual(await b.emit("p", 1), { status: "ignored" });
        assert.deepEqual(await b.emit("p", 2), { status: "received" });
        assert.deepEqual(await b.emit("q", 1), { status: "received" });
        assert.deepEqual(
          h.applied.slice(legacyBefore).map((l) => l.terminal),
          ["t", "tq"],
        );
        assert.match(h.applied[legacyBefore].text, /"text":"ordinary after rollback"/);
        assert.match(h.applied[legacyBefore + 1].text, /"text":"ordinary private request om_other5"/);
        assert.equal(h.requests, requestsBefore + 2);
        assert.equal(h.outbound.length, outboundBefore + 2);
        assert.deepEqual(await h.ledger(), claimed);
      },
    );
    const lock = join(h.stateDir, "worker.lock");
    assert.equal(existsSync(lock), false);
    // B': the ordinary entry reads claude-routing.json from the same state
    // directory. Current fact: a leftover selection file re-composes the route
    // for its target on the fallback path (a new source gets a Claude turn),
    // while the ledger's old sources stay duplicates.
    const requestsAfterB = h.requests;
    const afterB = await h.ledger();
    try {
      await withActivation(
        h,
        null,
        {
          ordinary: true,
          selectionFile: selection(target, profile(claudeExecutable, h.model.endpoint)),
          p: [claimedFirst, privateEventFor("om_atomic11", "Remember WORD-atomic11. Reply OK.")],
          q: [otherEvent("om_other6")],
        },
        async (c) => {
          assert.deepEqual(await c.emit("p", 1), { status: "duplicate" });
          // The ingress disposition settles on the durable receipt; the
          // turn's reply leaves in the background like any other turn's.
          assert.deepEqual(await c.emit("p", 2), { status: "received" });
          await eventually(
            () => h.outbound.length === outboundBefore + 3,
            "the re-composed route's new reply",
            60000,
          );
          assert.deepEqual(await c.emit("q", 1), { status: "received" });
          assert.equal(JSON.parse(h.outbound.at(-1).data.content).text, "stored WORD-atomic11");
          assert.equal(h.requests, requestsAfterB + 1);
          assert.deepEqual(
            h.applied.slice(legacyBefore + 2).map((l) => l.terminal),
            ["tq"],
          );
          const after = await h.ledger();
          assert.deepEqual(
            after.claims.map((c2) => c2.messageId),
            [...afterB.claims.map((c2) => c2.messageId), "om_atomic11"],
          );
          assert.deepEqual(
            after.turns.slice(afterB.turns.length).map((t) => t.status),
            ["completed"],
          );
        },
      );
    } finally {
      await rm(join(h.stateDir, "claude-routing.json"), { force: true });
    }
  },
);

function privateEventFor(messageId, text, { chat = "oc_dm", actor = "FAKE-OWNER" } = {}) {
  return {
    event_id: "evt_" + messageId,
    sender: { sender_type: "user", sender_id: { open_id: actor } },
    message: {
      message_id: messageId,
      chat_id: chat,
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text }),
    },
  };
}
