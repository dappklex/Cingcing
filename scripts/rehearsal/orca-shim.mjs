#!/usr/bin/env node
// Synthetic host observation for the offline CLI sequence rehearsal. This
// binary is ONLY ever reached through a throwaway clone whose
// scripts/release/owner-pilot-site.mjs `cli` constant was redirected here by
// a disclosed mechanical overlay commit — the real installed `orca` CLI is
// never replaced and the real host is never consulted.
//
// It answers exactly the four observation surfaces the stage tool and the
// operator steps use (status, plugin list, plugin dev load/unload, plugin dev
// request snapshot) with minimal synthetic state, so the sequence
// dependencies hold for real (verify before load sees not-loaded; seal
// requires the plugin unloaded). It deliberately REFUSES the one product
// transaction (decide-owner-pilot-claude-handover): the rehearsal records the
// boundary where the trusted writer's Core decision would begin — that
// transaction stays covered by the real-handler suites, and its first real
// run remains cutover-day. Everything else is an unexpected-subcommand
// refusal.
//
// State lives in .orca-rehearsal-shim-state.json inside the CURRENT working
// directory. hostQuery always sets cwd to dirname(site.stateDir) (the one
// stable, writable, per-site directory its fixed child env can express), so
// the driver and the stage tool resolve the same state file per site.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pluginKey = "local.cingcing";
const statePath = join(process.cwd(), ".orca-rehearsal-shim-state.json");

const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const fail = (code, message, extra = {}, status = 4) => {
  reply({ id: "local", ok: false, error: { code, message, ...extra } });
  process.exit(status);
};

const readState = () => JSON.parse(readFileSync(statePath, "utf8"));
const saveState = (state) =>
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

// Disclosed scheme: mirrors the real dev-load approval fingerprint being a
// deterministic function of the plugin directory identity (dev:<dir>).
const fingerprint = (dir) =>
  "ap1-" + createHash("sha256").update("dev:" + dir).digest("hex").slice(0, 32);

const argv = process.argv.slice(2);
const strip = (args, name) => {
  const i = args.indexOf(name);
  return i < 0 ? [args, undefined] : [args.filter((_, k) => k !== i && k !== i + 1), args[i + 1]];
};
let [rest, environment] = strip(argv, "--environment");
if (environment !== undefined && environment !== "local")
  fail("shim_unexpected_environment", "Only the local environment is simulated");
[rest] = strip(rest, "--json");

const snapshot = (state) => ({
  worker: {
    lifecycle: "running",
    startup: "complete",
    connections: state.connected ?? [state.projectId],
  },
  projects: state.projects ?? [
    { id: state.projectId, status: "active", connectionStatus: "connected" },
  ],
  ownerPilotInspection: true,
  // Defaults keep the P1/P2 behaviour byte-identical; the --p3-only driver
  // sets startAvailable:false plus the carried handover so the snapshot
  // mirrors the post-cutover writer precedent (main.mjs :1264
  // ownerPilotStartAvailable: !handover) and the switch step's
  // handover.inEffect branch can be exercised against a live writer.
  ownerPilotStartAvailable: state.startAvailable ?? true,
  ...(state.handover ? { ownerPilotClaudeHandover: state.handover } : {}),
});

if (rest.join(" ") === "status") {
  const state = readState();
  reply({
    ok: true,
    result: {
      app: { pid: state.hostPid },
      runtime: {
        runtimeId: state.runtimeId,
        appVersion: state.appVersion,
        state: "running",
      },
    },
  });
} else if (rest.join(" ") === "plugin list") {
  const state = readState();
  reply({
    ok: true,
    result: {
      plugins: state.loaded
        ? [
            {
              pluginKey,
              status: "running",
              isDev: true,
              needsReconsent: false,
              path: state.loaded,
            },
          ]
        : [],
    },
  });
} else if (rest[0] === "plugin" && rest[1] === "dev" && rest[2] === "load") {
  const dir = rest[3];
  const [args, approve] = strip(rest.slice(4), "--approve");
  if (args.length || !dir) fail("shim_unexpected_subcommand", "Unexpected load arguments", { args: rest });
  const state = readState();
  const fp = fingerprint(dir);
  if (approve === undefined) {
    // Mirrors the real receipt: exit 3, approval_required with the
    // fingerprint and the exact approve flag.
    reply({
      id: "local",
      ok: false,
      error: {
        code: "approval_required",
        message: `Development plugin requires approval. Fingerprint: ${fp}`,
        data: {
          pluginKey,
          action: "dev-load",
          approvalFingerprint: fp,
          contentIdentity: "dev:" + dir,
          approveFlag: "--approve " + fp,
          command: ["plugin", "dev", "load", dir, "--approve", fp],
          nextSteps: [
            "Review the plugin source, then re-run with " + "--approve " + fp,
          ],
        },
      },
      _meta: { runtimeId: null },
    });
    process.exit(3);
  }
  if (approve !== fp)
    fail("approval_mismatch", "Approval fingerprint does not match this plugin directory", {
      data: { expected: fp },
    });
  if (state.loaded && state.loaded !== dir)
    fail("plugin_already_loaded", "Another development plugin is already loaded", {
      data: { loaded: state.loaded },
    });
  state.loaded = dir;
  saveState(state);
  reply({
    ok: true,
    result: {
      path: dir,
      pluginKey,
      added: true,
      approval: "approve-flag",
      plugin: { pluginKey, status: "running", isDev: true, needsReconsent: false, path: dir },
    },
  });
} else if (rest[0] === "plugin" && rest[1] === "dev" && rest[2] === "unload") {
  const dir = rest[3];
  if (rest.length !== 4 || !dir) fail("shim_unexpected_subcommand", "Unexpected unload arguments", { args: rest });
  const state = readState();
  if (state.loaded !== dir)
    fail("plugin_not_loaded", "This development plugin is not the loaded one", {
      data: { loaded: state.loaded ?? null },
    });
  state.loaded = null;
  saveState(state);
  reply({ ok: true, result: { path: dir, pluginKey } });
} else if (rest[0] === "plugin" && rest[1] === "dev" && rest[2] === "request") {
  const dir = rest[3];
  const name = rest[4];
  let [args, data] = strip(rest.slice(5), "--data");
  [args] = strip(args, "--timeout-ms");
  if (args.length || !dir || !name) fail("shim_unexpected_subcommand", "Unexpected request arguments", { args: rest });
  const state = readState();
  if (state.loaded !== dir)
    fail("plugin_not_loaded", "The requested development plugin is not loaded", {
      data: { loaded: state.loaded ?? null },
    });
  if (name === "snapshot") {
    reply({ ok: true, result: { result: snapshot(state) } });
  } else if (name === "decide-owner-pilot-claude-handover") {
    // THE BOUNDARY. The trusted writer's Core transaction is a product
    // behaviour: it stays covered by the real-handler suites and its first
    // real run is cutover day. The shim refuses after recording the request,
    // so the rehearsal can prove the switch step reached exactly this point
    // (intent written, no switched receipt, no Core handover appended).
    state.refusedDecisions = [
      ...(state.refusedDecisions ?? []),
      { request: name, input: data ? JSON.parse(data) : null, refusedAt: new Date().toISOString(), id: randomUUID() },
    ];
    saveState(state);
    fail(
      "rehearsal_product_transaction_boundary",
      "Rehearsal boundary: the trusted writer's Core transaction is deliberately not simulated by the host shim",
      { data: { request: name }, _meta: { runtimeId: state.runtimeId } },
      5,
    );
  } else
    fail("shim_unexpected_request", "Unexpected product request", { data: { request: name } });
} else {
  fail("shim_unexpected_subcommand", "Unexpected orca subcommand", { args: rest }, 2);
}
