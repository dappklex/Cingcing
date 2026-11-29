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
import { Store, createProject } from "../src/core.mjs";
import { FeishuConnection } from "../src/feishu.mjs";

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
        if (name === "secrets.delete") {
          store.delete(params.key);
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
      // The loader's convenience members close over its own hostCall —
      // recorded here in the same calls log (same {name, params, options}
      // shape) so zero-I/O assertions cover BOTH channels.
      get: async (key) => {
        calls.push({ name: "secrets.get", params: { key }, options: undefined });
        return store.has(key) ? store.get(key) : null;
      },
      set: async (key, value) => {
        calls.push({ name: "secrets.set", params: { key, value }, options: undefined });
        store.set(key, value);
        return { ok: true };
      },
      delete: async (key) => {
        calls.push({ name: "secrets.delete", params: { key }, options: undefined });
        store.delete(key);
        return { ok: true };
      },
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
  // top level, a missing keys table, a keys array — and a version other
  // than the pinned 1 (N1: the same version pin assertSettledJournal
  // enforces at activation; a journal of another vintage is not a journal
  // this gate answers for).
  const unreadable = [
    ["broken json", "{not json"],
    ["top-level array", JSON.stringify([1])],
    ["missing keys", JSON.stringify({ version: 1 })],
    ["keys array", JSON.stringify({ version: 1, keys: [] })],
    ["keys null", JSON.stringify({ version: 1, keys: null })],
    [
      "version 2",
      JSON.stringify({ version: 2, keys: { "app:p": entry("acknowledged") } }),
    ],
    ["version missing", JSON.stringify({ keys: { "app:p": entry("acknowledged") } })],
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

  // Entry shapes assertSettledJournal refuses at activation (N2, the same
  // shape rule: every entry must be {phase: "acknowledged" |
  // "unreconciled"}) refuse the whole namespace here too — a null, a
  // phaseless or an unknown-phase entry anywhere in the keys table stops
  // every key's get and set, with zero host calls.
  const odd = [
    ["null entry", JSON.stringify({ version: 1, keys: { "app:p": null } })],
    ["phaseless entry", JSON.stringify({ version: 1, keys: { "app:p": {} } })],
    [
      "unknown phase",
      JSON.stringify({ version: 1, keys: { "app:p": { phase: "settled" } } }),
    ],
  ];
  for (const [index, [name, body]] of odd.entries()) {
    const dir = join(root, `odd-${index}`);
    await mkdir(dir);
    await writeFile(journalFile(dir), body);
    const h = fakeHost({ "app:p": "app-secret-fixture" });
    const refusal = (error) => {
      assert.equal(error.message, "credential_write_unreconciled");
      return true;
    };
    await assert.rejects(
      () => wrap(h.host, dir).host.call("secrets.get", { key: "app:p" }),
      refusal,
      name,
    );
    await assert.rejects(
      () => wrap(h.host, dir).host.call("secrets.set", { key: "app:p", value: VALUE }),
      refusal,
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
  // N4: the gate is constructed WITH the stateDir argument. A gate built
  // without it would refuse every string-key secrets call
  // credential_journal_unreadable — fail-closed, but equal to all fallback
  // credentials dead, and the module-level tests (which pass the stateDir
  // themselves) would never see it.
  assert.match(
    source,
    /withCredentialJournalGate\(host, \{ stateDir: site\.stateDir \}\)/,
  );
  // Count pin (R-r2-1): the gated wiring above is the fallback's ONLY
  // activatePlugin entry — the existence pins above cannot see a second
  // ungated activatePlugin appended after the gated call (review mutation
  // M1 stays green without this).
  assert.equal(source.split("activatePlugin(").length - 1, 1);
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

// =====================================================================
// (i) The loader's top-level secrets convenience members (plugin-host-
//     entry.js g(): secrets {get,set,delete}, each closing over its own
//     hostCall and therefore able to bypass the host seam entirely) are
//     REPLACED on the gated copy by members that answer through the same
//     gateSecrets — same refusal codes, the exact param shapes the
//     loader's members deliver ({key} / {key,value} / {key}) — and
//     host.call("secrets.delete") is gated with the same rule as set
//     (the fallback is not a re-record entry). Refusals happen before the
//     raw member runs (zero host I/O on either channel); everything else
//     reaches the raw member. The replacement is frozen like the loader's.
// =====================================================================
test("(i) convenience secrets members answer through the same gate: refusals with zero host I/O, passthrough otherwise, frozen replacement", async (t) => {
  const root = await tmpTree(t, "convenience");
  const dir = join(root, "state");
  await writeJournal(dir, {
    [CLAUDE_KEY]: entry("unreconciled"),
    "app:p": entry("acknowledged"),
    "token:p": entry("acknowledged"),
  });
  const f = fakeHost({
    "app:p": "app-secret-fixture",
    "token:p": "token-fixture",
    [CLAUDE_KEY]: "uncertain-fixture-value",
  });
  const gated = wrap(f.host, dir);
  // The replacement is a frozen object of its own, not the raw member set.
  assert.equal(Object.isFrozen(gated.secrets), true);
  assert.notEqual(gated.secrets, f.host.secrets);

  const refusal = (error) => {
    assert.equal(error.code, "credential_write_unreconciled");
    assert.equal(error.message, "credential_write_unreconciled");
    return true;
  };
  // Refusals on the convenience channel, before the raw member: get, set
  // and delete of the unreconciled key — and delete through the host.call
  // seam under the same rule.
  await assert.rejects(() => gated.secrets.get(CLAUDE_KEY), refusal);
  await assert.rejects(() => gated.secrets.set(CLAUDE_KEY, VALUE), refusal);
  await assert.rejects(() => gated.secrets.delete(CLAUDE_KEY), refusal);
  await assert.rejects(
    () => gated.host.call("secrets.delete", { key: CLAUDE_KEY }),
    refusal,
  );
  assert.equal(secretsCalls(f).length, 0);
  assert.equal(f.store.get(CLAUDE_KEY), "uncertain-fixture-value");

  // The namespace fence holds on the convenience channel too: with a
  // writing intent anywhere, even an acknowledged key's convenience read
  // refuses.
  const writing = join(root, "writing");
  await writeJournal(writing, { "app:p": entry("writing") });
  const g = fakeHost({ "app:p": "app-secret-fixture" });
  await assert.rejects(
    () => wrap(g.host, writing).secrets.get("app:p"),
    refusal,
  );
  assert.equal(secretsCalls(g).length, 0);

  // Non-refusal paths reach the raw members (the store answers, both
  // channels). The host.call delete passthrough uses an acknowledged key.
  assert.equal(await gated.secrets.get("app:p"), "app-secret-fixture");
  await gated.secrets.set("app:p", VALUE);
  assert.equal(f.store.get("app:p"), VALUE);
  await gated.secrets.delete("app:p");
  assert.equal(f.store.has("app:p"), false);
  await gated.host.call("secrets.delete", { key: "token:p" });
  assert.equal(f.store.has("token:p"), false);
  // Exactly two deletes crossed raw seams — one per channel (the
  // convenience app:p delete and the host.call token:p delete); the
  // refused CLAUDE_KEY convenience delete contributed none.
  assert.equal(f.calls.filter((c) => c.name === "secrets.delete").length, 2);
});

// =====================================================================
// (h) The composition, end to end (the review's P3, donated): the gated
//     host copy under a FULL activatePlugin ordinary entry with a live
//     Claude profile and a Feishu stand-in ingress. The journal holds
//     claude:<project>:<profile> = unreconciled while the RAW host still
//     holds that key's value — the very fact "unreconciled" means the
//     host may or may not have stored the write. The launch read for
//     that key must never reach the raw host, no session child may
//     start, and the settlement is the blocked waiting_credentials with
//     nothing delivered and nothing outbound. On a pre-gate tree the
//     same composition reads the uncertain value and starts the child
//     (this file's red control).
// =====================================================================
test("(h) composition: a live launch under an unreconciled claude key never reads the raw host and no session child starts", { timeout: 180000 }, async (t) => {
  const root = await tmpTree(t, "compose");
  const dir = join(root, "state");
  const workspace = join(root, "private");
  await mkdir(workspace);
  const COMPOSE_KEY = "claude:p:claude-live";
  const UNCERTAIN = "uncertain-fixture-value-0123456789abcdef";
  await writeJournal(dir, { [COMPOSE_KEY]: entry("unreconciled") });
  // The Core file, seeded the way the routing-entry harness seeds it.
  const store = new Store(join(dir, "state.json"));
  await store.load();
  await store.transact((s) => {
    s.projects.push(
      createProject({
        id: "p",
        name: "Project",
        workspacePath: workspace,
        worktreeId: "p-worktree",
        terminalHandle: "p-terminal",
        appId: "cli_fixture",
        ownerId: "ou_owner",
        allowedChatIds: [],
        defaultTarget: "dm-agent",
        targets: [
          {
            id: "dm-agent",
            label: "dm",
            workspacePath: workspace,
            worktreeId: "p-dm-worktree",
            terminalHandle: "p-terminal",
            harness: "codex",
          },
        ],
        bootstrapStatus: "delivered",
        introductionEstablished: true,
      }),
    );
  });
  const f = fakeHost({
    "app:p": "fixture-local-only",
    "token:p": "fixture-token",
    [COMPOSE_KEY]: UNCERTAIN,
  });
  const wired = wrap(f.host, dir);
  const handlers = new Map();
  const observed = new Map();
  const events = [];
  const outbound = [];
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
            outbound.push(request);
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
  const instance = await activatePlugin(wired, {
    stateDirectory: dir,
    orca,
    connectionFactory: (config) =>
      new FeishuConnection({
        ...config,
        sdk,
        onMessage: (event, context) =>
          observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
      }),
    claudeRouting: {
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" }],
      profile: {
        id: "claude-live",
        provider: "claude",
        mode: "live",
        executable: probe,
        model: "glm-5.4",
        contractVersion: "claude-dm-v1",
        contract: "You answer the project owner's current Feishu message.",
        endpoint: claudeLiveGateway.endpoint,
      },
      observe: (record) => events.push(record),
    },
  });
  t.after(() => instance.close());
  await instance.recovery;
  const receive = async (messageId, text) => {
    observed.delete("cli_fixture");
    const result = handlers.get("cli_fixture")["im.message.receive_v1"](
      {
        event_id: "evt_" + messageId,
        app_id: "cli_fixture",
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: messageId,
          chat_id: "oc_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      },
      {},
      {},
    );
    await Promise.resolve();
    return observed.get("cli_fixture") ?? result;
  };
  await receive("om_1", "Remember WORD-1. Reply OK.");
  const until = Date.now() + 90000;
  let settled;
  while (Date.now() < until && !settled) {
    settled = events.findLast((e) => e.kind === "settled" && e.messageId === "om_1");
    if (!settled) await new Promise((r) => setTimeout(r, 50));
  }
  // The protection: the raw host never sees a claude:* secrets read on
  // EITHER channel, no session child ever starts, and the settlement is
  // the blocked waiting_credentials with nothing delivered and nothing
  // outbound.
  const claudeAsks = f.calls.filter(
    (c) => c.name === "secrets.get" && String(c.params?.key).startsWith("claude:"),
  );
  assert.equal(claudeAsks.length, 0);
  await assert.rejects(
    readFile(join(workspace, ".claude-env-probe-session.json")),
  );
  assert.deepEqual(
    {
      code: settled?.code,
      delivery: settled?.delivery,
      state: settled?.state,
    },
    { code: "waiting_credentials", delivery: "none", state: "blocked" },
  );
  assert.equal(outbound.length, 0);
});
