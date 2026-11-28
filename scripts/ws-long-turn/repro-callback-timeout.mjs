// Isolated reproduction for the Claude ingress WS callback deadline on the
// NORMAL route (no handover hold involved): the private-chat route keeps the
// ingress callback open across the model turn and the reply send
// (managed-claude-routing.mjs turn(): dispatch -> wait -> deliver), and the
// async WS host fences any callback older than its fixed 60 s
// callbackTimeoutMs (feishu-ws-host.mjs). This script drives the packaged
// entry (release-shaped bundle, like the paired package) over the isolated
// adapter fixture and a gated loopback model, then records:
//   1. the fence itself (host faultCode, component health, ACK withheld),
//   2. whether the in-flight turn's reply can still leave after the fence,
//   3. whether later sources on the same transport are received at all,
//   4. whether the product's own periodic transport check replaces the fenced
//      transport within ~3 of its 30 s intervals,
//   5. what a reload (close + fresh activation) recovers, and how a
//      redelivery of the lost source is deduplicated.
// Nothing here reaches Feishu, the live gateway or any real model; the CLI
// talks only to the loopback model on 127.0.0.1. No production state is read.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../claude-validation/model.mjs";
import { fixture } from "../../test/fixtures/plugin-atomic-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const release = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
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
if (!claudeExecutable) {
  console.error("Claude Code 2.1.81 is not installed");
  process.exit(1);
}
const evidence = {
  tool: "scripts/ws-long-turn/repro-callback-timeout.mjs",
  baseline: "42b3392",
  claudeExecutable,
  phases: {},
  timeline: [],
};
const log = (phase, entry) => {
  evidence.timeline.push({ at: Date.now(), phase, ...entry });
  console.log(`[${phase}]`, JSON.stringify(entry));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Release-shaped package, exactly like test/claude-atomic-host.test.mjs: the
// route stays a runtime import beside the entry.
const base = await realpath(await mkdtemp(join(tmpdir(), "ws-long-turn-")));
const out = join(base, "package");
await mkdir(out);
for (const [name, entryPoint] of [
  ["managed-claude-routing.mjs", "src/managed-claude-routing.mjs"],
  ["context-worker.mjs", "src/context-worker.mjs"],
])
  await build({ ...release, target: "node24", entryPoints: [entryPoint], outfile: join(out, name) });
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
evidence.package = { out, mainBytes: (await readFile(entry, "utf8")).length };
const composition = await import(pathToFileURL(entry).href);

// Delay fixture: the FIRST model request stays pending until released; every
// later request answers at once. The pending HTTP call is the "long model
// turn" that keeps the ingress callback open past the 60 s deadline.
let modelHoldResolve;
const modelHold = new Promise((r) => (modelHoldResolve = r));
let modelRequests = 0;
const model = await localModel((body) => {
  const wire = JSON.stringify(body.messages);
  const word = /WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none";
  modelRequests++;
  if (modelRequests === 1) {
    evidence.phases.model = { firstRequestHeld: true, word };
    return modelHold.then(() => ({ type: "text", text: "late stored " + word }));
  }
  return Promise.resolve({
    type: "text",
    text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + word,
  });
});

const outbound = [];
const gates = [];
const steps = [];
const f = await fixture(null, {
  base,
  composition,
  wsFixture(n) {
    return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
  },
  onRestClient(client) {
    client.im.message.create = async (request) => {
      outbound.push({ ...request, at: Date.now() });
      return { code: 0, data: { message_id: "om_out" + outbound.length } };
    };
  },
});
await f.seed();
const ledger = async () => {
  const file = join(f.domain.actualRoot, "managed-claude.sqlite");
  if (!existsSync(file)) return { claims: [] };
  const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  const soft = (name, sql) => {
    try {
      return rows(sql);
    } catch (e) {
      return ["ERR " + e.message];
    }
  };
  try {
    return {
      claims: soft("claims", "SELECT message_id FROM claude_dm_sources ORDER BY claimed_at"),
      turns: soft("turns", "SELECT status FROM managed_turns ORDER BY input_seq"),
      outbox: soft("outbox", "SELECT * FROM managed_outbox ORDER BY seq"),
      deliveries: soft("deliveries", "SELECT * FROM managed_deliveries"),
      launches: soft("launches", "SELECT state FROM managed_launches"),
      dispatches: soft("dispatches", "SELECT code FROM managed_dispatches"),
    };
  } finally {
    db.close();
  }
};
const projectHealth = () => {
  const p = f.handle?.store?.snapshot()?.projects.find((x) => x.id === "p");
  return {
    connectionStatus: p?.connectionStatus ?? null,
    lastError: p?.lastError ?? null,
    transport: p?.componentHealth?.transport ?? null,
    ingress: p?.componentHealth?.ingress ?? null,
  };
};
const hostHealth = () => f.hosts.at(-1)?.getHealthSnapshot?.() ?? null;
const gateView = () => ({
  started: Atomics.load(gates[0], 5),
  eventsSent: Atomics.load(gates[0], 6),
  acks: Atomics.load(gates[0], 4),
});

const profile = {
  id: "claude-loopback",
  provider: "claude",
  mode: "fixture",
  executable: claudeExecutable,
  model: "claude-sonnet-4-6",
  contractVersion: "claude-dm-v1",
  contract: "You answer the project owner's current Feishu message using only this conversation.",
  endpoint: model.endpoint,
};
const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const privateEventFor = (messageId, text) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
  message: {
    message_id: messageId,
    chat_id: "oc_dm",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});
async function activate(pSteps) {
  gates.push(new Int32Array(new SharedArrayBuffer(64)));
  steps.push(pSteps);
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
      managedClaudeRouting: { projects: [target], profile },
    },
    {
      native: null,
      orca: {
        async workspaces() {
          return [];
        },
        async send() {
          return { status: "input_accepted" };
        },
      },
    },
  );
  f.handle = plugin;
  const instance = plugin.ready ? await plugin.ready : plugin;
  await instance.recovery;
  const end = Date.now() + 20000;
  while (f.callbacks.length < before + 1 && Date.now() < end) await sleep(50);
  return { plugin, instance };
}
const emitP = (n) => {
  Atomics.add(gates[gates.length - 1], 0, 1);
  Atomics.notify(gates[gates.length - 1], 0);
};

// ---- Phase 1: normal route, one source whose model turn outruns 60 s. ----
const DIAG = process.argv.includes("--diag");
const a1 = await activate([
  privateEventFor("om_ws1", "Remember WORD-slow1. Reply OK."),
  privateEventFor("om_ws2", "late new source before reload"),
]);
if (DIAG) {
  // Observation-only pass: rich per-5 s state, no later phases.
  const t0d = Date.now();
  emitP(1);
  while (Date.now() - t0d < 75000) {
    await sleep(5000);
    const h = hostHealth();
    log("diag", {
      ms: Date.now() - t0d,
      gate: gateView(),
      host: h && { state: h.state, faultCode: h.faultCode ?? null, sdkState: h.sdkState ?? null },
      health: projectHealth(),
      workers: f.counts.workers,
      modelRequests,
      outbound: outbound.length,
    });
  }
  evidence.phases.diag = { gate: gateView(), hostSnapshot: hostHealth(), modelRequests, ledger: await ledger() };
  await f.handle?.close?.();
  await model.close();
  await rm(base, { recursive: true, force: true });
  await writeFile("/tmp/ws-long-turn/repro-diag.json", JSON.stringify(evidence, null, 2));
  console.log("EVIDENCE /tmp/ws-long-turn/repro-diag.json");
  process.exit(0);
}
const t0 = Date.now();
log("emit", { step: 1, message: "om_ws1", note: "model reply held; callback open" });
emitP(1);
let fencedAt = null;
const isFenced = (h) =>
  Boolean(h) &&
  (h.faultCode === "callback_timeout" ||
    (h.state === "failed" && h.faultCode != null));
while (Date.now() - t0 < 90000) {
  await sleep(1000);
  const h = hostHealth();
  if (isFenced(h) && !fencedAt) {
    fencedAt = Date.now() - t0;
    log("fence", {
      afterMs: fencedAt,
      faultCode: h.faultCode,
      gate: gateView(),
      health: projectHealth(),
    });
    break;
  }
  if (gateView().acks >= 1) {
    log("early-ack", { afterMs: Date.now() - t0, gate: gateView() });
    break;
  }
}
evidence.phases.fence = {
  observed: Boolean(fencedAt),
  afterMs: fencedAt,
  hostSnapshot: hostHealth(),
  gate: gateView(),
  projectHealth: projectHealth(),
  workersStarted: f.counts.workers,
  factoryCalls: f.callbacks.length,
};
if (!fencedAt) {
  // Unexpected: the callback settled inside the deadline on this route.
  evidence.phases.fence.note = "NO FENCE within 90 s";
}

// ---- Phase 2: the model finishes AFTER the fence. Can the reply leave? ----
modelHoldResolve();
await sleep(20000);
evidence.phases.afterModelCompletes = {
  modelRequests,
  outbound: outbound.map((o) => ({ text: JSON.parse(o.data.content).text, at: o.at })),
  ledger: await ledger(),
  gate: gateView(),
  hostSnapshot: hostHealth(),
};
log("model-released", { modelRequests, outbound: outbound.length, ledger: evidence.phases.afterModelCompletes.ledger });

// ---- Phase 3: a new source on the same transport. ----
const gateBefore = gateView();
emitP(2);
await sleep(15000);
evidence.phases.newSourceOnFencedTransport = {
  gateBefore,
  gateAfter: gateView(),
  modelRequests,
  outbound: outbound.length,
  receivedAnything: gateView().eventsSent > gateBefore.eventsSent,
};
log("new-source", evidence.phases.newSourceOnFencedTransport);

// ---- Phase 4: the product's own periodic check (30 s interval) — does it
// replace the fenced transport? Watch ~3 intervals. ----
const workersBefore = f.counts.workers;
const factoryBefore = f.callbacks.length;
for (let i = 1; i <= 3; i++) {
  await sleep(31000);
  log("periodic-check", {
    interval: i,
    workers: f.counts.workers,
    factoryCalls: f.callbacks.length,
    hostState: hostHealth()?.state,
    projectHealth: projectHealth(),
  });
  try {
    await a1.instance.runtime?.recheckTransport?.();
  } catch {}
}
evidence.phases.periodicCheck = {
  workersBefore,
  workersAfter: f.counts.workers,
  factoryBefore,
  factoryAfter: f.callbacks.length,
  hostSnapshot: hostHealth(),
  projectHealth: projectHealth(),
};

// ---- Phase 5: reload (close + fresh activation) + redelivery + new source. ----
await a1.plugin.close();
const a2 = await activate([
  privateEventFor("om_ws1", "Remember WORD-slow1. Reply OK."), // Feishu-style redelivery
  privateEventFor("om_ws3", "Return the remembered word"),
]);
const requestsBeforeReload = modelRequests;
const outboundBeforeReload = outbound.length;
const t5 = Date.now();
emitP(1);
await sleep(3000);
emitP(2);
const end5 = Date.now() + 90000;
while (Date.now() < end5 && outbound.length < outboundBeforeReload + 1) await sleep(500);
evidence.phases.afterReload = {
  waitedMs: Date.now() - t5,
  gate: (() => {
    const g = gates[gates.length - 1];
    return { started: Atomics.load(g, 5), eventsSent: Atomics.load(g, 6), acks: Atomics.load(g, 4) };
  })(),
  newModelRequests: modelRequests - requestsBeforeReload,
  newOutbound: outbound.slice(outboundBeforeReload).map((o) => JSON.parse(o.data.content).text),
  ledger: await ledger(),
  hostSnapshot: hostHealth(),
  projectHealth: projectHealth(),
};
log("after-reload", evidence.phases.afterReload);

await a2.plugin.close();
await model.close();
await rm(base, { recursive: true, force: true });
const target_file = process.argv.includes("--evidence")
  ? process.argv[process.argv.indexOf("--evidence") + 1]
  : "/tmp/ws-long-turn-repro.json";
await writeFile(target_file, JSON.stringify(evidence, null, 2));
console.log("EVIDENCE", target_file);
