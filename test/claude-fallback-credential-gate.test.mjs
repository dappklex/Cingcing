// The ordinary (schema-6 fallback) entry's secrets channel gains a per-key
// read denial: a gated copy of the host refuses secrets.get/set out of an
// unsettled credential journal BEFORE any host call, and passes everything
// else through untouched. This is the acceptance condition the runbook
// records for the day a "re-prepare after failed P2" path is delivered
// (runbook d558cfc, review R-r2-2): the ordinary fallback entry
// (owner-pilot-fallback.mjs, schema-6 branch) wires
// withCredentialJournalGate(host, { stateDir }) so an unreconciled key is
// never read as "no value" and a writing intent refuses the whole namespace —
// the read-side semantics the atomic entry's transport credentials already
// enforce (src/transport-credentials.mjs metadata()). Journal facts: a file
// the gate cannot read refuses fail-closed (credential_journal_unreadable);
// a missing file means no keys at all (the assertSettledJournal reading in
// scripts/release/owner-pilot-site.mjs). Host fact: the real loader hands
// activate() an object frozen through and through, so every fake host below
// replicates that frozen shape (outer frozen, members frozen, call/has
// arrows, call taking the loader's third options argument) — a plain
// mutable fake would mask a gate that only works on unfrozen hosts.
// Fixture facts only: synthetic values, synthetic state directories, no
// production, no real orca.
//
// RED-CONTROL SEAM (deliberate, documented): the gate module is imported
// dynamically and may be absent. On a tree older than the gate commit the
// wrap() below degrades to identity — exactly the pre-gate behavior where
// secrets go straight to the host — so the refusal cases ((b),(d),(e),(f))
// must FAIL there with a host secrets counter > 0 (or a missing wiring pin),
// which is this suite's behavioural red control, while the pass-through
// equivalences ((a),(c)) stay green on both trees. On the delivered tree the
// module is always present and wrap() is always the real gate.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { activatePlugin } from "../src/main.mjs";
import {
  claudeLiveGateway,
  openClaudeSession,
} from "../src/claude-managed.mjs";

let gate = null;
try {
  gate = (
    await import("../scripts/release/fallback-credential-gate.mjs")
  ).withCredentialJournalGate;
} catch {
  // Pre-gate tree: wrap() below degrades to identity (the red control).
}
const wrap = (host, stateDir) => (gate ? gate(host, { stateDir }) : host);

const probe = fileURLToPath(
  new URL("fixtures/claude-env-probe.mjs", import.meta.url),
);
const VALUE = "glm-fixture-value-0123456789abcdef-0001";
const CLAUDE_KEY = "claude:p:prof1";

const journalFile = (dir) => join(dir, "credential-intents.json");
const entry = (phase) => ({
  epoch: 1,
  writeId: "00000000-0000-4000-8000-000000000001",
  phase,
});
const writeJournal = async (dir, keys) => {
  await mkdir(dir, { recursive: true });
  await writeFile(
    journalFile(dir),
    JSON.stringify({ version: 1, keys: { ...keys } }),
  );
};

// A fake ordinary-entry host replicating the real loader's host constructor
// (plugin-host-entry.js g(), sha256 84e63c7a…, the build assertHost pins):
// an object literal frozen through and through — outer Object.freeze, every
// member Object.freeze, host.call/host.has arrow functions, call taking the
// loader's (method, params, options{signal}) three-argument shape. Every
// host call records the ORIGINAL params/options references so identity can
// be asserted.
function fakeHost(values = {}) {
  const calls = [];
  const store = new Map(Object.entries(values));
  const handlers = new Map();
  const commands = new Map();
  const dispose = () => ({ dispose() {} });
  const host = Object.freeze({
    api: Object.freeze({ major: 1, minor: 0 }),
    commands: Object.freeze({
      register(name, fn) {
        commands.set(name, fn);
        return dispose();
      },
    }),
    events: Object.freeze({ on() { return dispose(); } }),
    hooks: Object.freeze({ on() { return dispose(); } }),
    host: Object.freeze({
      call: async (name, params, options) => {
        calls.push({ name, params, options });
        if (name === "secrets.get")
          return {
            value: store.has(params.key) ? store.get(params.key) : null,
          };
        if (name === "secrets.set") {
          store.set(params.key, params.value);
          return { ok: true };
        }
        return { ok: true };
      },
      has: (name) => name === "statusBar.update",
    }),
    panels: Object.freeze({
      handle(name, fn) {
        handlers.set(name, fn);
        return dispose();
      },
      post() {},
    }),
    storage: Object.freeze({
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      keys: async () => [],
    }),
    settings: Object.freeze({
      get: async () => ({}),
      set: async () => {},
    }),
    secrets: Object.freeze({
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    }),
    grantedCapabilities: Object.freeze([]),
    log: () => {},
  });
  return { host, calls, store, handlers, commands };
}
const secretsCalls = (f) =>
  f.calls.filter((c) => c.name === "secrets.get" || c.name === "secrets.set");

const orca = {
  async workspaces() {
    return [];
  },
  async send() {
    return { status: "turn_started" };
  },
};

async function tmpTree(t, name) {
  const root = await mkdtemp(join(tmpdir(), `cingcing-fallback-gate-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// The ordinary entry started against a wrapped host, ready to serve (the
// claude-credential-entry.test.mjs P2 startup-and-wait shape).
async function startedEntry(t, root, journalKeys, values) {
  const dir = join(root, "state");
  if (journalKeys) await writeJournal(dir, journalKeys);
  const f = fakeHost(values);
  const wired = wrap(f.host, dir);
  const instance = await activatePlugin(wired, {
    stateDirectory: dir,
    orca,
  });
  t.after(() => instance.close());
  await instance.recovery;
  return { f, instance, wired };
}

// =====================================================================
// (a) Pass-through equivalence: the wrapped ordinary entry and the raw
//     ordinary entry start identically over an all-acknowledged journal —
//     same startup, same panel result, same secrets call sequence, same
//     app/token reads, same state.json (volatile fields normalized).
// =====================================================================
test("(a) acknowledged journal: the wrapped ordinary entry behaves identically to the raw one", async (t) => {
  const root = await tmpTree(t, "equiv");
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  const acknowledged = {
    [CLAUDE_KEY]: entry("acknowledged"),
    "app:p": entry("acknowledged"),
    "token:p": entry("acknowledged"),
  };
  await writeJournal(dirA, acknowledged);
  await writeJournal(dirB, acknowledged);
  const fA = fakeHost({ "app:p": "app-secret-fixture", "token:p": "token-fixture" });
  const fB = fakeHost({ "app:p": "app-secret-fixture", "token:p": "token-fixture" });
  const a = await activatePlugin(wrap(fA.host, dirA), {
    stateDirectory: dirA,
    orca,
  });
  const b = await activatePlugin(fB.host, { stateDirectory: dirB, orca });
  t.after(async () => {
    await a.close();
    await b.close();
  });
  await a.recovery;
  await b.recovery;

  // The same face action on both sides: the ordinary entry's credential
  // write panel (the sole entry face of the launch credential).
  const resultA = await fA.handlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  const resultB = await fB.handlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  assert.deepEqual(resultA, { ok: true, credentialRef: CLAUDE_KEY });
  assert.deepEqual(resultA, resultB);

  // The same app/token reads through the host seam on both sides.
  const appA = await fA.host.host.call("secrets.get", { key: "app:p" });
  const appB = await fB.host.host.call("secrets.get", { key: "app:p" });
  const tokenA = await fA.host.host.call("secrets.get", { key: "token:p" });
  const tokenB = await fB.host.host.call("secrets.get", { key: "token:p" });
  assert.deepEqual(appA, appB);
  assert.deepEqual(tokenA, tokenB);
  assert.deepEqual(appA, { value: "app-secret-fixture" });

  // Identical secrets call sequences (the gate itself makes no host calls;
  // the journal read is a local file read).
  assert.deepEqual(
    secretsCalls(fA).map((c) => [c.name, c.params.key]),
    secretsCalls(fB).map((c) => [c.name, c.params.key]),
  );

  // Same persisted state, up to fields that record wall-clock facts of the
  // run itself.
  const normalize = (state) => JSON.parse(JSON.stringify(state));
  assert.deepEqual(
    normalize(JSON.parse(await readFile(join(dirA, "state.json"), "utf8"))),
    normalize(JSON.parse(await readFile(join(dirB, "state.json"), "utf8"))),
  );

  // The store kept the written value on both sides.
  assert.equal(fA.store.get(CLAUDE_KEY), VALUE);
  assert.equal(fB.store.get(CLAUDE_KEY), VALUE);
});

// =====================================================================
// (b) A requested unreconciled key refuses get and set before any host
//     call — both at the raw wrapped seam and at the ordinary entry's
//     own set-claude-credential face.
// =====================================================================
test("(b) unreconciled key: wrapped secrets.get/set refuse with zero host calls, and the ordinary entry's credential panel refuses too", async (t) => {
  const root = await tmpTree(t, "unrec");
  const dir = join(root, "state");
  await writeJournal(dir, {
    [CLAUDE_KEY]: entry("unreconciled"),
    "app:p": entry("acknowledged"),
  });
  const f = fakeHost({ "app:p": "app-secret-fixture" });
  const wrapped = wrap(f.host, dir);
  const refusal = (error) => {
    assert.equal(error.code, "credential_write_unreconciled");
    assert.equal(error.message, "credential_write_unreconciled");
    return true;
  };
  await assert.rejects(
    () => wrapped.host.call("secrets.get", { key: CLAUDE_KEY }),
    refusal,
  );
  await assert.rejects(
    () => wrapped.host.call("secrets.set", { key: CLAUDE_KEY, value: VALUE }),
    refusal,
  );
  assert.equal(secretsCalls(f).length, 0);

  // The same refusal at the ordinary entry's own face, through the full
  // activatePlugin composition (the wired shape owner-pilot-fallback.mjs
  // hands to activatePlugin).
  const instance = await activatePlugin(wrapped, {
    stateDirectory: dir,
    orca,
  });
  t.after(() => instance.close());
  await instance.recovery;
  await assert.rejects(
    f.handlers.get("set-claude-credential")({
      projectId: "p",
      profileId: "prof1",
      value: VALUE,
    }),
    refusal,
  );
  assert.equal(secretsCalls(f).length, 0);
});

// =====================================================================
// (c) Other keys pass through: acknowledged app:*/token:* get/set reach
//     the host with the SAME params object (identity, no cloning) and the
//     same answers the raw host gives.
// =====================================================================
test("(c) other keys pass through with identical params identity and answers", async (t) => {
  const root = await tmpTree(t, "other");
  const dir = join(root, "state");
  await writeJournal(dir, {
    [CLAUDE_KEY]: entry("unreconciled"),
    "app:p": entry("acknowledged"),
    "token:p": entry("acknowledged"),
  });
  const values = { "app:p": "app-secret-fixture", "token:p": "token-fixture" };
  const f = fakeHost(values);
  const g = fakeHost(values);
  const wrapped = wrap(f.host, dir);

  const getParams = { key: "app:p" };
  const got = await wrapped.host.call("secrets.get", getParams);
  const gotRaw = await g.host.host.call("secrets.get", { key: "app:p" });
  assert.deepEqual(got, gotRaw);
  assert.deepEqual(got, { value: "app-secret-fixture" });
  assert.equal(secretsCalls(f).at(-1).params, getParams);

  const setParams = { key: "token:p", value: VALUE };
  await wrapped.host.call("secrets.set", setParams);
  await g.host.host.call("secrets.set", { key: "token:p", value: VALUE });
  assert.equal(secretsCalls(f).at(-1).params, setParams);
  assert.deepEqual(f.store.get("token:p"), g.store.get("token:p"));
  assert.equal(f.store.get("token:p"), VALUE);
});

// =====================================================================
// (d) Claude launch: with claude:<project>:<profile> unreconciled, the
//     launch read through the wired ordinary entry refuses before the
//     host (counter 0) and openClaudeSession reports the launch as
//     never started with waiting_credentials — null is never carried
//     forward as "no value".
// =====================================================================
test("(d) unreconciled launch credential: the ordinary entry's launch read refuses with zero host calls and the session never starts", { timeout: 60000 }, async (t) => {
  const root = await tmpTree(t, "launch");
  const { f, instance, wired } = await startedEntry(
    t,
    root,
    { [CLAUDE_KEY]: entry("unreconciled") },
    {},
  );
  await instance.close();
  // The reader is the plugin's own ordinary-path host read (src/main.mjs
  // secrets.get over callHost) on the very host object the entry wired —
  // exactly the seam the route's claudeCredentials (src/main.mjs) reaches
  // the wrapped host through.
  const reader = async (key) =>
    (await wired.host.call("secrets.get", { key })).value;
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await assert.rejects(
    openClaudeSession({
      executable: probe,
      cwd: workspace,
      model: "glm-5.4",
      contract: "You answer the project owner's current message.",
      contextMcp: { endpoint: "http://127.0.0.1:1/mcp", token: "fixture-token" },
      endpoint: claudeLiveGateway.endpoint,
      credential: { projectId: "p", profileId: "prof1", get: reader },
    }),
    (error) =>
      error.code === "waiting_credentials" && error.neverStarted === true,
  );
  assert.equal(secretsCalls(f).length, 0);
  // The build probe ran (it precedes the credential read), but no session
  // child ever did.
  await assert.rejects(readFile(join(workspace, ".claude-env-probe-session.json")));
});

// =====================================================================
// (e) Namespace fence: any writing intent refuses the whole namespace;
//     a missing journal passes through; an unreadable journal refuses
//     fail-closed with zero host calls.
// =====================================================================
test("(e) writing intent refuses the whole namespace, missing journal passes, unreadable journal refuses fail-closed", async (t) => {
  const root = await tmpTree(t, "fence");
  const writing = join(root, "writing");
  await writeJournal(writing, {
    "app:p": entry("writing"),
    [CLAUDE_KEY]: entry("unreconciled"),
  });
  const f = fakeHost({ "app:p": "app-secret-fixture" });
  const wrapped = wrap(f.host, writing);
  const refusal = (error) => {
    assert.equal(error.code, "credential_write_unreconciled");
    return true;
  };
  await assert.rejects(
    () => wrapped.host.call("secrets.get", { key: "app:p" }),
    refusal,
  );
  await assert.rejects(
    () => wrapped.host.call("secrets.get", { key: CLAUDE_KEY }),
    refusal,
  );
  await assert.rejects(
    () => wrapped.host.call("secrets.set", { key: "app:p", value: VALUE }),
    refusal,
  );
  assert.equal(secretsCalls(f).length, 0);

  // A missing journal file is no keys at all: the call passes through.
  const missing = join(root, "missing");
  await mkdir(missing);
  const g = fakeHost({ "app:p": "app-secret-fixture" });
  const passed = await wrap(g.host, missing).host.call("secrets.get", {
    key: "app:p",
  });
  assert.deepEqual(passed, { value: "app-secret-fixture" });
  assert.equal(secretsCalls(g).length, 1);

  // Unreadable journals refuse fail-closed: broken JSON, a non-object
  // top level, a missing keys table, a keys array.
  const unreadable = [
    ["broken json", "{not json"],
    ["top-level array", JSON.stringify([1])],
    ["missing keys", JSON.stringify({ version: 1 })],
    ["keys array", JSON.stringify({ version: 1, keys: [] })],
    ["keys null", JSON.stringify({ version: 1, keys: null })],
  ];
  for (const [index, [name, body]] of unreadable.entries()) {
    const dir = join(root, `unreadable-${index}`);
    await mkdir(dir);
    await writeFile(journalFile(dir), body);
    const h = fakeHost({ "app:p": "app-secret-fixture" });
    const failure = (error) => {
      assert.equal(error.message, "credential_journal_unreadable");
      return true;
    };
    await assert.rejects(
      () => wrap(h.host, dir).host.call("secrets.get", { key: "app:p" }),
      failure,
      name,
    );
    await assert.rejects(
      () => wrap(h.host, dir).host.call("secrets.set", { key: "app:p", value: VALUE }),
      failure,
      name,
    );
    assert.equal(secretsCalls(h).length, 0, name);
  }
});

// =====================================================================
// (f) The wiring: the fallback entry's schema-6 branch composes the
//     gate around the host it hands activatePlugin, importing the
//     wrapper from the gate module — and the module exports it.
// =====================================================================
test("(f) the schema-6 fallback branch wires withCredentialJournalGate around the host", async (t) => {
  assert.equal(typeof gate, "function");
  const source = await readFile(
    fileURLToPath(
      new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url),
    ),
    "utf8",
  );
  const branch = source.indexOf("receipt.schema === 6");
  assert.ok(branch > 0);
  assert.match(
    source,
    /import\s*\{\s*withCredentialJournalGate\s*\}\s*from\s*"\.\/fallback-credential-gate\.mjs"/,
  );
  const wiring = source.indexOf("withCredentialJournalGate(");
  assert.ok(
    wiring > branch,
    "the schema-6 branch must wrap the host before activatePlugin",
  );
});

// =====================================================================
// (g) The loader's real host shape: frozen through and through, so a
//     Proxy cannot substitute for the non-writable non-configurable
//     `host` member (the Proxy get invariant throws — the B1 red on the
//     first gate commit). The gate must deliver the same refusal on a
//     frozen replica of the loader's host constructor: the ordinary
//     entry starts (the statusBar host.host.has check passes through
//     the delegated has), the secrets refusal still throws the code
//     with zero raw host secrets calls, a non-secrets call carries all
//     three loader arguments to the raw host untouched, and has
//     delegates.
// =====================================================================
test("(g) frozen loader-shaped host: the gated copy starts the entry, refuses secrets with zero raw calls, forwards the third call argument, and delegates has", async (t) => {
  const root = await tmpTree(t, "frozen");
  const dir = join(root, "state");
  await writeJournal(dir, {
    [CLAUDE_KEY]: entry("unreconciled"),
    "app:p": entry("acknowledged"),
  });
  const f = fakeHost({ "app:p": "app-secret-fixture" });
  assert.equal(Object.isFrozen(f.host), true);
  const gated = wrap(f.host, dir);
  // The gated copy preserves the loader's frozen contract and is not the
  // raw host, with its own inner host member.
  assert.notEqual(gated, f.host);
  assert.notEqual(gated.host, f.host.host);
  assert.equal(Object.isFrozen(gated), true);
  assert.equal(Object.isFrozen(gated.host), true);

  // The ordinary entry starts against the gated copy: the statusBar
  // check (src/main.mjs host.host.has) passes through the delegated has.
  const instance = await activatePlugin(gated, {
    stateDirectory: dir,
    orca,
  });
  t.after(() => instance.close());
  await instance.recovery;

  // The secrets refusal still throws the code, the raw host never sees a
  // secrets call, and the entry's own credential panel refuses the same
  // way through the full composition.
  const refusal = (error) => {
    assert.equal(error.code, "credential_write_unreconciled");
    return true;
  };
  await assert.rejects(
    () => gated.host.call("secrets.get", { key: CLAUDE_KEY }),
    refusal,
  );
  await assert.rejects(
    () =>
      f.handlers.get("set-claude-credential")({
        projectId: "p",
        profileId: "prof1",
        value: VALUE,
      }),
    refusal,
  );
  assert.equal(secretsCalls(f).length, 0);

  // Acknowledged keys pass through to the raw host.
  assert.deepEqual(await gated.host.call("secrets.get", { key: "app:p" }), {
    value: "app-secret-fixture",
  });

  // A non-secrets call carries all three loader arguments to the raw host
  // untouched (the loader's call signature is (method, params, options)
  // and the third argument carries the cancellation signal).
  const params = { text: "fixture" };
  const options = { signal: undefined };
  await gated.host.call("statusBar.update", params, options);
  assert.deepEqual(f.calls.at(-1), {
    name: "statusBar.update",
    params,
    options,
  });
  assert.equal(f.calls.at(-1).params, params);
  assert.equal(f.calls.at(-1).options, options);

  // host.has delegates to the raw host's has.
  assert.equal(gated.host.has("statusBar.update"), true);
  assert.equal(gated.host.has("workspace.changed"), false);
});
