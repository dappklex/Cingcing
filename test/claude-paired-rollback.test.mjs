// Isolated rollback evidence for the formal Claude pair (bundleOwnerPair's
// candidate and its ordinary fallback), product-entry layer: the atomic entry
// (createAtomicPlugin) from a bundle built like the release pair, then the
// ordinary entry (activatePlugin: the path scripts/release/owner-pilot-fallback
// .mjs opens through legacy(host)) on the same state directory. The real Claude
// Code 2.1.81 CLI answers the isolated loopback model; Feishu is a stand-in.
// Nothing here reaches the live gateway, Feishu, a host or a production site.
//
// Layers kept apart on purpose (the loader layer is scripts/verify-claude-paired
// -rollback.mjs; the real fallback entry is test/claude-paired-fallback-
// entry.test.mjs): an installed-loader refusal proves only that nothing was
// touched; what the ordinary entry does to the site once it opens is proven
// here, on the product entry itself.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { createProject } from "../src/core.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import { trailingStatusTag } from "../src/status-tag.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { ledgerSnapshot } from "./fixtures/sqlite-ledger-dump.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const completedReply = (wire) => {
  const raw = JSON.parse(wire.data.content).text;
  const tag = trailingStatusTag(raw);
  return {
    body: tag ? raw.slice(0, raw.length - tag.length).trim() : raw,
    tag,
  };
};
// The release pair's own bundling (scripts/release/bundle-owner-pair.mjs).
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
// p: the project the candidate's route served (the rolled-back target).
// q: an ordinary project that never had a Claude route.
// r: a project with its own, independently enabled Claude route (the
//    selection file's second target) that the rollback did not touch.
const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const other = { projectId: "q", ownerId: "FAKE-OWNER-Q", appId: "FAKE-APP-Q" };
const independent = { projectId: "r", ownerId: "FAKE-OWNER-R", appId: "FAKE-APP-R" };
const apps = { p: target, q: other, r: independent };
const selection = (proj, prof) => ({ projects: [proj], profile: prof });

async function packageOwnedHost(out) {
  for (const entryPoint of ["src/managed-claude-routing.mjs", "src/context-worker.mjs"])
    await build({ ...release, target: "node24", entryPoints: [entryPoint], outfile: join(out, entryPoint.split("/").pop()) });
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

// Tables whose rows differ between two dumps, with the row delta per table.
function changedTables(before, after) {
  const out = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = JSON.stringify(before.tables[name] ?? [], replacer),
      b = JSON.stringify(after.tables[name] ?? [], replacer);
    if (a !== b) {
      const rows = (d) => (d.tables[name] ?? []).map((r) => JSON.stringify(r, replacer));
      const [ra, rb] = [rows(before), rows(after)];
      out[name] = {
        before: ra.length,
        after: rb.length,
        added: rb.filter((r) => !ra.includes(r)).length,
        removed: ra.filter((r) => !rb.includes(r)).length,
      };
    }
  }
  return out;
}
const replacer = (k, v) => (typeof v === "bigint" ? v.toString() : v);

// Byte-level view of the same ledger before and after an open: which 4096-byte
// pages differ, and which SQLite header fields (page 1) changed.
function changedPages(before, after) {
  const pages = [];
  for (let p = 0; (p + 1) * 4096 <= Math.max(before.length, after.length); p++)
    if (!before.subarray(p * 4096, (p + 1) * 4096).equals(after.subarray(p * 4096, (p + 1) * 4096)))
      pages.push(p + 1);
  return pages;
}
const headerFields = {
  changeCounter: 24,
  sizeInPages: 28,
  freelistTrunk: 32,
  freelistCount: 36,
  schemaCookie: 40,
  userVersion: 60,
  versionValidFor: 92,
};
function headerDelta(before, after) {
  const out = {};
  for (const [name, offset] of Object.entries(headerFields)) {
    const a = before.readUInt32BE(offset),
      b = after.readUInt32BE(offset);
    if (a !== b) out[name] = [a, b];
  }
  return out;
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
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-paired-rollback-")));
  const out = join(base, "package");
  await mkdir(out);
  const composition = await import(await packageOwnedHost(out));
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
  let failSends = 0;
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
              if (failSends > 0) {
                failSends--;
                throw new Error("fixture: send outcome unknown");
              }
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
          if (failSends > 0) {
            failSends--;
            throw new Error("fixture: send outcome unknown");
          }
          return { code: 0, data: { message_id: "om_out" + outbound.length } };
        };
      },
    },
  );
  cleanups.push(async () => {
    await model.close();
  });
  const store = await f.seed();
  for (const [id, binding, name] of [
    ["q", other, "Other"],
    ["r", independent, "Independent"],
  ]) {
    const workspace = join(base, "workspace-" + id);
    await mkdir(workspace);
    await store.transact((s) => {
      s.projects.push(
        createProject({
          id,
          name,
          workspacePath: workspace,
          worktreeId: "w" + id,
          terminalHandle: "t" + id,
          appId: binding.appId,
          ownerId: binding.ownerId,
          bootstrapStatus: "delivered",
          introductionEstablished: true,
        }),
      );
    });
    f.values.set("app:" + id, "FAKE-APP-SECRET-" + id);
    f.values.set("token:" + id, "c".repeat(64));
  }
  const stateDir = f.domain.actualRoot;
  const claudeLedger = join(stateDir, "managed-claude.sqlite");
  const ledger = async () =>
    existsSync(claudeLedger) ? ledgerSnapshot(claudeLedger) : null;
  // Core's durable records on the same site (state.json): what the rollback
  // must keep, read-only, as plain JSON.
  const core = async () => {
    const state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    return {
      projects: state.projects.map((p) => [p.id, p.status, p.ownerId, p.appId, p.terminalHandle]),
      ownerPilotLedger: state.ownerPilotLedger ?? null,
      ownerPilotClaudeHandover: state.ownerPilotClaudeHandover ?? null,
      messages: (state.messages ?? []).map((m) => [m.id, m.direction, m.source?.messageId, m.status]),
      deliveries: (state.deliveries ?? []).map((d) => [d.id, d.status]),
      events: (state.events ?? []).map((e) => [e.id, e.source?.messageId]),
      decisions: (state.decisions ?? []).map((d) => [d.id, d.status]),
    };
  };
  site = Object.freeze({
    model,
    outbound,
    ledger,
    core,
    stateDir,
    claudeLedger,
    failNextSends(n) {
      failSends = n;
    },
    get applied() {
      return legacy.filter((l) => /"text":"/.test(l.text));
    },
    get requests() {
      return model.requests.length;
    },
    get connections() {
      return ordinaryConnections;
    },
    async activate(
      claude,
      { p: pSteps = [], q: qSteps = [], r: rSteps = [], ordinary = false, selectionFile, options: extra = {} } = {},
    ) {
      const order = ["p", "q", "r"],
        input = { p: pSteps, q: qSteps, r: rSteps };
      // Every activation starts with working sends; a failed-send budget is
      // set inside the activation that wants it.
      failSends = 0;
      // Only the atomic entry connects through Worker stand-ins, each with
      // its own gate; the ordinary entry connects in-process.
      if (!ordinary) gates.push(...order.map(() => new Int32Array(new SharedArrayBuffer(64))));
      steps.push(pSteps, qSteps, rSteps);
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
      if (selectionFile !== undefined)
        await writeFile(join(stateDir, "claude-routing.json"), JSON.stringify(selectionFile), { mode: 0o600 });
      const instance = ordinary
        ? await composition.activatePlugin(f.host, {
            stateDirectory: stateDir,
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
            ...extra,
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
      f.handle = instance;
      const live = instance.ready ? await instance.ready : instance;
      await live.recovery;
      const count = order.length;
      if (ordinary) await eventually(() => ordinaryConnections >= ordinaryBefore + count, "all ordinary connections");
      else await eventually(() => f.callbacks.length >= before + count, "all connections");
      const gate = (projectId) => gates[gates.length - count + order.indexOf(projectId)];
      return {
        instance: live,
        lock: ordinary ? join(stateDir, "worker.lock") : null,
        // Step numbers are 1-based; the acknowledgement proves the ingress
        // callback settled, whatever it decided.
        async emit(projectId, step) {
          if (ordinary) {
            const appId = apps[projectId].appId;
            const handler = ordinaryHandlers.get(appId)?.["im.message.receive_v1"];
            assert.ok(handler, projectId + " ordinary connection");
            ordinaryResults.delete(appId);
            // The registered handler is the SDK's to await; a rejection of
            // its wrapper is the real client's log line, not this test's.
            void Promise.resolve(handler(input[projectId][step - 1], {})).catch(() => {});
            await Promise.resolve();
            const settled = ordinaryResults.get(apps[projectId].appId);
            assert.ok(settled, projectId + " ingress " + step + " settled");
            return settled;
          }
          Atomics.add(gate(projectId), 0, 1);
          Atomics.notify(gate(projectId), 0);
          await eventually(
            () => Atomics.load(gate(projectId), 4) === step,
            projectId + " ingress " + step + " acknowledgement",
            90000,
          );
        },
      };
    },
  });
  return site;
}
async function withActivation(h, claude, steps, run, options) {
  const a = await h.activate(claude, { ...steps, ...options });
  try {
    return await run(a);
  } finally {
    await a.instance.close();
  }
}
const privateEventFor = (messageId, text, { chat = "oc_dm", actor = "FAKE-OWNER" } = {}) => ({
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
const otherEvent = (messageId) =>
  privateEventFor(messageId, "ordinary private request " + messageId, {
    chat: "oc_other",
    actor: other.ownerId,
  });
const independentEvent = (messageId, text) =>
  privateEventFor(messageId, text, { chat: "oc_r", actor: independent.ownerId });
const selectionFileOf = (h) => join(h.stateDir, "claude-routing.json");
async function removeSelectionFile(h) {
  await rm(selectionFileOf(h), { force: true });
}

test(
  "rollback A/B on one site: the candidate's real sent, uncertain and claimed rows survive the ordinary entry row by row; old claims stay denied, nothing is re-sent, new sources and other projects are ordinary",
  { timeout: 240000, skip },
  async (t) => {
    const h = await harness();
    const claimedFirst = privateEventFor("om_rb1", "Remember WORD-rb1. Reply OK.");
    const claimedSecond = privateEventFor("om_rb2", "Return the remembered word");
    const requestsBefore = h.requests,
      outboundBefore = h.outbound.length,
      legacyBefore = h.applied.length;
    assert.equal(await h.ledger(), null, "no Claude ledger before the candidate");
    // A: the candidate serves the owner's private chat through the Claude
    // route. The first reply is delivered; the second send's outcome is
    // unknown (the stand-in drops it), so its receipt stays uncertain.
    await withActivation(
      h,
      selection(target, profile(claudeExecutable, h.model.endpoint)),
      { p: [claimedFirst, claimedSecond] },
      async (a) => {
        await a.emit("p", 1);
        await eventually(() => h.outbound.length === outboundBefore + 1, "first receipt", 60000);
        assert.deepEqual(completedReply(h.outbound.at(-1)), {
          body: "stored WORD-rb1",
          tag: "【IDLE】",
        });
        // From here every send's outcome is unknown.
        h.failNextSends(3);
        await a.emit("p", 2);
        await eventually(
          async () => (await h.ledger())?.tables.managed_deliveries?.some((d) => d.state === "uncertain"),
          "uncertain delivery recorded",
          60000,
        );
        assert.equal(h.requests, requestsBefore + 2);
        assert.equal(h.applied.length, legacyBefore);
      },
    );
    await eventually(async () => {
      const launches = (await h.ledger())?.tables.managed_launches ?? [];
      return launches.length > 0 && launches.every((l) => l.state === "stopped");
    }, "candidate launch stopped by its own close");
    const candidate = await h.ledger();
    assert.deepEqual(
      candidate.tables.claude_dm_sources.map((c) => c.message_id),
      ["om_rb1", "om_rb2"],
    );
    assert.deepEqual(
      candidate.tables.managed_deliveries.map((d) => d.state).sort(),
      ["sent", "uncertain"],
    );
    const coreAfterCandidate = await h.core();
    const bytesBefore = await readFile(h.claudeLedger);
    // B: the ordinary entry (the fallback's own path) on the same state
    // directory with no selection file. It holds the worker lock, keeps the
    // redelivered claimed source denied, leaves the uncertain delivery alone
    // (no second attempt, no send), serves a genuinely new source of the
    // rolled-back target and the other projects through the ordinary path.
    await withActivation(
      h,
      null,
      {
        ordinary: true,
        p: [claimedFirst, privateEventFor("om_rb3", "ordinary after rollback")],
        q: [otherEvent("om_other1")],
        r: [independentEvent("om_r1", "ordinary for the independent project")],
      },
      async (b) => {
        assert.equal(existsSync(b.lock), true);
        assert.deepEqual(await b.emit("p", 1), { status: "ignored" });
        assert.deepEqual(await b.emit("p", 2), { status: "received" });
        assert.deepEqual(await b.emit("q", 1), { status: "received" });
        assert.deepEqual(await b.emit("r", 1), { status: "received" });
        assert.deepEqual(
          h.applied.slice(legacyBefore).map((l) => l.terminal),
          ["t", "tq", "tr"],
        );
        assert.match(h.applied[legacyBefore].text, /"text":"ordinary after rollback"/);
        assert.equal(h.requests, requestsBefore + 2);
        assert.equal(h.outbound.length, outboundBefore + 2, "the uncertain reply is not re-sent");
      },
    );
    assert.equal(existsSync(join(h.stateDir, "worker.lock")), false);
    const afterB = await h.ledger();
    assert.equal(afterB.identity, candidate.identity, "the Claude ledger is the same file");
    // Every row and index page is byte-identical. The one page that differs
    // is the header: ConversationStore's constructor re-runs its migration
    // chain on every open, and its user_version re-stamp bumps the file
    // change counter (version-valid-for with it). Byte identity of the whole
    // file is therefore not a property of any open, here or in production;
    // row identity is, and is asserted below.
    const bytesAfter = await readFile(h.claudeLedger);
    const pages = changedPages(bytesBefore, bytesAfter),
      header = headerDelta(bytesBefore, bytesAfter);
    t.diagnostic(`ledger ${candidate.sha.slice(0, 12)} -> ${afterB.sha.slice(0, 12)}: pages ${JSON.stringify(pages)}, header ${JSON.stringify(header)}`);
    assert.deepEqual(pages, [1], "only the header page differs");
    assert.deepEqual(header, {
      changeCounter: header.changeCounter,
      versionValidFor: header.changeCounter,
    });
    assert.equal(header.changeCounter[1] - header.changeCounter[0], 1, "one open, one header write");
    assert.deepEqual(changedTables(candidate, afterB), {}, "every Claude ledger row is preserved");
    assert.deepEqual(afterB.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "uncertain"]);
    const coreAfterB = await h.core();
    assert.deepEqual(coreAfterB.ownerPilotLedger, coreAfterCandidate.ownerPilotLedger);
    assert.deepEqual(coreAfterB.ownerPilotClaudeHandover, coreAfterCandidate.ownerPilotClaudeHandover);
    assert.deepEqual(coreAfterB.projects, coreAfterCandidate.projects);
    // Core keeps every record the candidate left (same order, same
    // disposition) and only appends the ordinary sends of this activation.
    for (const name of ["deliveries", "messages", "events", "decisions"])
      assert.deepEqual(
        coreAfterB[name].slice(0, coreAfterCandidate[name].length),
        coreAfterCandidate[name],
        name + " keep their disposition",
      );
    assert.deepEqual(
      coreAfterB.deliveries.slice(coreAfterCandidate.deliveries.length).map((d) => d[1]),
      ["input_accepted", "input_accepted", "input_accepted"],
    );
  },
);

test(
  "rollback B' (negative, product entry): a leftover claude-routing.json naming the rolled-back target re-composes the Claude route for it on the ordinary entry",
  { timeout: 180000, skip },
  async (t) => {
    const h = await harness();
    assert.ok(await h.ledger(), "the site carries the candidate's ledger");
    const before = await h.ledger();
    const requestsBefore = h.requests,
      outboundBefore = h.outbound.length,
      legacyBefore = h.applied.length;
    await withActivation(
      h,
      null,
      {
        ordinary: true,
        selectionFile: selection(target, profile(claudeExecutable, h.model.endpoint)),
        p: [privateEventFor("om_rb4", "Remember WORD-rb4. Reply OK.")],
        q: [otherEvent("om_other2")],
      },
      async (b) => {
        // The rolled-back target's new source gets a Claude turn again.
        assert.deepEqual(await b.emit("p", 1), { status: "received" });
        await eventually(() => h.outbound.length === outboundBefore + 1, "a Claude reply for the rolled-back target", 60000);
        assert.deepEqual(completedReply(h.outbound.at(-1)), {
          body: "stored WORD-rb4",
          tag: "【IDLE】",
        });
        assert.equal(h.requests, requestsBefore + 1);
        assert.deepEqual(await b.emit("q", 1), { status: "received" });
        assert.deepEqual(h.applied.slice(legacyBefore).map((l) => l.terminal), ["tq"]);
      },
    );
    const after = await h.ledger();
    assert.equal(after.identity, before.identity, "re-composition appends to the same ledger file; it does not replace it");
    t.diagnostic("B' ledger delta: " + JSON.stringify(changedTables(before, after)));
    assert.ok(after.tables.claude_dm_sources.some((c) => c.message_id === "om_rb4"));
    await removeSelectionFile(h);
  },
);

test(
  "rollback B'' (negative, product entry): a leftover claude-routing.json the ordinary entry cannot compose refuses the whole activation, serving no project; the refusal releases the worker lock and touches neither ledger",
  { timeout: 120000, skip },
  async () => {
    const h = await harness();
    const before = await h.ledger();
    const coreBefore = await h.core();
    const lock = join(h.stateDir, "worker.lock");
    assert.equal(existsSync(lock), false);
    for (const [file, refusal] of [
      ["{ not json", /不是合法 JSON/],
      [JSON.stringify(selection(target, { ...profile(claudeExecutable, h.model.endpoint), executable: "/nonexistent/claude" })), /Claude executable unavailable/],
    ]) {
      await writeFile(selectionFileOf(h), file, { mode: 0o600 });
      const connections = h.connections,
        applied = h.applied.length,
        requests = h.requests,
        outbound = h.outbound.length;
      await assert.rejects(
        h.activate(null, { ordinary: true }),
        refusal,
      );
      // Nothing served any project: no connection, no ordinary send, no turn.
      assert.equal(h.connections, connections);
      assert.equal(h.applied.length, applied);
      assert.equal(h.requests, requests);
      assert.equal(h.outbound.length, outbound);
      // The lock the ordinary entry took before reading the selection file is
      // released on the way out (composePlugin's catch releases for the
      // ordinary entry), so the refusal leaves no stale lock behind: a later
      // activation with a readable selection, or none, can open the site.
      assert.equal(existsSync(lock), false, "the refused activation released the worker lock");
      // Both ledgers are untouched.
      assert.deepEqual(changedTables(before, await h.ledger()), {});
      assert.deepEqual(await h.core(), coreBefore);
    }
    // Every restart with the file in place refuses again.
    await assert.rejects(h.activate(null, { ordinary: true }), /Claude executable unavailable/);
    assert.equal(existsSync(lock), false);
    await removeSelectionFile(h);
  },
);

test(
  "rollback scope (product entry): with a leftover selection file naming the rolled-back target and another independently enabled route, claudeRouting:false disables both; a target-filtered selection keeps the independent route and does not re-assemble the rolled-back target",
  { timeout: 240000, skip },
  async (t) => {
    const h = await harness();
    const file = {
      projects: [target, independent],
      profile: profile(claudeExecutable, h.model.endpoint),
    };
    const requestsBefore = h.requests,
      outboundBefore = h.outbound.length,
      legacyBefore = h.applied.length;
    const before = await h.ledger();
    // Scope 1: the global disable. Neither the rolled-back target nor the
    // independent route is composed; every project takes the ordinary path.
    await withActivation(
      h,
      null,
      {
        ordinary: true,
        selectionFile: file,
        options: { claudeRouting: false },
        p: [privateEventFor("om_rb5", "p after rollback")],
        r: [independentEvent("om_r2", "Remember WORD-r2. Reply OK.")],
      },
      async (b) => {
        assert.deepEqual(await b.emit("p", 1), { status: "received" });
        assert.deepEqual(await b.emit("r", 1), { status: "received" });
        assert.deepEqual(h.applied.slice(legacyBefore).map((l) => l.terminal), ["t", "tr"]);
        assert.equal(h.requests, requestsBefore);
        assert.equal(h.outbound.length, outboundBefore);
      },
    );
    assert.deepEqual(changedTables(before, await h.ledger()), {}, "no Claude ledger row changes under the global disable");
    // Scope 2: the selection without the rolled-back target, passed through
    // the ordinary entry's existing claudeRouting option (no new interface).
    // The independent route stays composed; the rolled-back target does not
    // come back.
    const legacyMiddle = h.applied.length;
    await withActivation(
      h,
      { ...file, projects: [independent] },
      {
        ordinary: true,
        selectionFile: file,
        p: [privateEventFor("om_rb6", "p stays ordinary")],
        r: [independentEvent("om_r3", "Remember WORD-r3. Reply OK.")],
      },
      async (c) => {
        assert.deepEqual(await c.emit("p", 1), { status: "received" });
        assert.deepEqual(await c.emit("r", 1), { status: "received" });
        await eventually(() => h.outbound.length === outboundBefore + 1, "the independent route's reply", 60000);
        assert.deepEqual(completedReply(h.outbound.at(-1)), {
          body: "stored WORD-r3",
          tag: "【IDLE】",
        });
        assert.equal(h.requests, requestsBefore + 1);
        assert.deepEqual(h.applied.slice(legacyMiddle).map((l) => l.terminal), ["t"]);
        assert.match(h.applied[legacyMiddle].text, /"text":"p stays ordinary"/);
      },
    );
    const after = await h.ledger();
    assert.equal(after.identity, before.identity);
    assert.ok(!after.tables.claude_dm_sources.some((c) => c.message_id === "om_rb6"), "the rolled-back target's source is never claimed");
    assert.ok(after.tables.claude_dm_sources.some((c) => c.message_id === "om_r3"), "the independent route claims its own source");
    t.diagnostic("scope ledger delta: " + JSON.stringify(changedTables(before, after)));
    await removeSelectionFile(h);
  },
);

test(
  "rollback side fact (product entry): an uncertain reply holds one of the two delivery slots of the site's Claude ledger for good, so the rolled-back target's unknown outcome outlives it; a second one stops every Claude reply on the site, the independent route's included, before any send",
  { timeout: 240000, skip },
  async (t) => {
    const h = await harness();
    const file = selection(independent, profile(claudeExecutable, h.model.endpoint));
    const before = await h.ledger();
    // One slot is still held by the rolled-back target's uncertain reply.
    const uncertain = before.tables.managed_deliveries.find((d) => d.state === "uncertain");
    assert.deepEqual(before.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "sent", "sent", "uncertain"]);
    assert.deepEqual(
      before.tables.managed_delivery_capacity.map((c) => c.outbox_id),
      [uncertain.outbox_id],
      "the slot names the uncertain reply itself",
    );
    const outboundBefore = h.outbound.length,
      requestsBefore = h.requests;
    // A second uncertain reply, this time the independent route's own: its
    // send outcome is unknown, so its slot is held too.
    await withActivation(
      h,
      file,
      { ordinary: true, selectionFile: file, r: [independentEvent("om_r4", "Remember WORD-r4. Reply OK.")] },
      async (b) => {
        h.failNextSends(1);
        assert.equal((await b.emit("r", 1)).status, "received");
        // Since cc85236 receive() settles on the durable claim and returns
        // immediately; the turn runs in the background (routing's track()
        // owns its outcome). Wait until the background turn has been
        // observed — its failed send recorded the second uncertain row —
        // BEFORE ending the activation, so close() no longer lands in the
        // enroll/admission window (where the just-claimed source is refused
        // session_conflict and fenced, never served). Tests follow the
        // receipt; same fix as the long-turn line's fa1a491.
        await eventually(
          async () => (await h.ledger()).tables.managed_deliveries.filter((d) => d.state === "uncertain").length === 2,
          "the independent route's failed send recorded uncertain",
          30000,
        );
      },
    );
    const middle = await h.ledger();
    assert.deepEqual(middle.tables.managed_deliveries.map((d) => d.state).sort(), ["sent", "sent", "sent", "uncertain", "uncertain"]);
    assert.equal(middle.tables.managed_delivery_capacity.length, 2, "both slots held");
    assert.equal(h.outbound.length, outboundBefore + 1);
    // The independent route's next reply never leaves: the turn runs (one
    // more model request), the send is refused by the ledger. At 4886ef0 the
    // refusal also surfaced a second time as an unhandled rejection in the
    // owning process: receive() re-throws the failed turn's error out of
    // operation (managed-claude-routing.mjs) and detached the cleanup through
    // `void operation.finally(...)`, whose promise nobody handled. From
    // b9c681d on the cleanup is `operation.finally(...).catch(() => {})`, so
    // the refusal reaches the caller once. The runner's listener is still set
    // aside so that a regression shows here as a diff, not as a crash.
    const unhandled = [],
      runner = process.listeners("unhandledRejection"),
      record = (reason) => unhandled.push(reason);
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", record);
    let closed;
    try {
      const c = await h.activate(file, {
        ordinary: true,
        selectionFile: file,
        r: [independentEvent("om_r5", "Remember WORD-r5. Reply OK.")],
      });
      const outcome = await c.emit("r", 1).then(
        (value) => value,
        (error) => error,
      );
      t.diagnostic("independent reply with both slots held: " + (outcome?.code ?? outcome?.delivery ?? outcome?.status));
      // cc85236's receive() settles on the durable claim and returns
      // {status:"received"}; the refusal no longer surfaces to the caller.
      // The background turn still runs to completion — its reply enters the
      // outbox and a delivery row is joined — but the send is refused by the
      // exhausted slots, so the row stays "pending" forever: never sent, no
      // attempt, no receipt (nothing writes a dispatch code here either).
      // Assert the same facts from the ledger: om_r5's dispatch row exists
      // and its delivery row is pending (the outbound and request counts
      // below carry the "turn ran, reply never left" half).
      await eventually(
        async () => {
          const tables = (await h.ledger()).tables;
          const dispatch = tables.managed_dispatches.find((row) => row.source_key === "om_r5");
          return (
            dispatch != null &&
            tables.managed_deliveries.some((row) => row.dispatch === dispatch.id && row.state === "pending")
          );
        },
        "om_r5's delivery row exists and stays pending (never sent)",
        30000,
      );
      await new Promise((resolve) => setImmediate(resolve));
      closed = await c.instance.close().then(
        () => "closed",
        (error) => error,
      );
    } finally {
      process.off("unhandledRejection", record);
      for (const listener of runner) process.on("unhandledRejection", listener);
    }
    t.diagnostic("close with both slots held and one reply pending: " + (closed?.code ?? closed));
    assert.equal(closed, "closed", "close is not blocked by the refused reply");
    assert.deepEqual(unhandled, [], "the refused reply's error is handled: no unhandled rejection");
    const after = await h.ledger();
    t.diagnostic("capacity ledger delta: " + JSON.stringify(changedTables(middle, after)));
    assert.equal(h.requests, requestsBefore + 2, "both turns ran");
    assert.equal(h.outbound.length, outboundBefore + 1, "the second reply is not sent at all");
    assert.equal(after.tables.managed_delivery_capacity.length, 2, "no slot was freed");
    assert.deepEqual(after.tables.managed_deliveries.map((d) => d.state).sort(), ["pending", "sent", "sent", "sent", "uncertain", "uncertain"]);
    assert.deepEqual(changedTables(before, after).managed_deliveries, { before: 4, after: 6, added: 2, removed: 0 }, "the earlier rows are kept as they were");
    await removeSelectionFile(h);
  },
);
