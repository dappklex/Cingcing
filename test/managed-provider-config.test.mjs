import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createManagedProviderConfig } from "../src/managed-provider-config.mjs";

// Prefer the integration checkout's actual adapter. This isolated branch has
// no adapter files: its fallback reads the reviewed baseline git objects into
// memory, without checking out production files. Evaluation starts no provider.
async function loadAdapter() {
  const local = new URL("../src/codex-managed.mjs", import.meta.url);
  if (existsSync(local)) return import(local.href);
  const repo = dirname(dirname(fileURLToPath(import.meta.url)));
  const baseline = "1df65841498b0d269b4e52c6054b148eb639be72";
  const source = (file) =>
    execFileSync("git", ["show", `${baseline}:src/${file}`], {
      cwd: repo,
      encoding: "utf8",
    });
  const url = (text) =>
    "data:text/javascript;base64," + Buffer.from(text).toString("base64");
  const transportUrl = url(source("codex-stdio.mjs"));
  return import(
    url(
      source("codex-managed.mjs").replace(
        '"./codex-stdio.mjs"',
        JSON.stringify(transportUrl),
      ),
    )
  );
}
const adapter = await loadAdapter();
const { buildCodexInput } = adapter;
const capabilities = () => ({
  providerVersion: "0.167.0",
  ownedThread: true,
  tools: true,
  images: false,
  resume: false,
});
const identity = () => ({ origin: "new-owned", accessMode: "read-only" });
const snapshot = (body = "你好") => ({
  current: { messageId: "message-1", seq: 1, body },
  references: [],
});
const error = (code) => (e) => {
  assert.ok(e instanceof Error);
  assert.equal(e.code, code);
  assert.equal(e.outcome, "not_submitted");
  assert.equal(e.message, `Managed provider: ${code}`);
  assert.equal(e.cause, undefined);
  return true;
};
function fixture(t, overrides = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "managed-config-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const profiles = [
    {
      id: "test",
      mode: "fixture",
      executable: join(root, "fake-codex"),
      model: "fixture-model",
      contractVersion: "v1",
      contract: "Trusted short contract.",
    },
  ];
  const options = {
    profiles,
    authorizedWorkspaces: [workspace],
    mode: "fixture",
    buildCodexInput,
    ...overrides,
  };
  const config = createManagedProviderConfig(options);
  return {
    root,
    workspace,
    profiles,
    config,
    options,
    request: { providerProfileId: "test", workspacePath: workspace },
  };
}

test("unconfigured live auth is rejected before a caller can open a provider", (t) => {
  const f = fixture(t);
  const profiles = [{ ...f.profiles[0], id: "live", mode: "live" }];
  const config = createManagedProviderConfig({
    ...f.options,
    mode: "live",
    profiles,
  });
  let opened = 0;
  const openAfterResolve = () => {
    config.resolve({ ...f.request, providerProfileId: "live" });
    opened++;
  };
  assert.throws(openAfterResolve, error("waiting_credentials"));
  assert.equal(opened, 0);
  assert.throws(
    () => config.resolve({ ...f.request, auth: "ready" }),
    error("invalid_options"),
  );
  assert.throws(
    () =>
      createManagedProviderConfig({
        ...f.options,
        profiles: [{ ...profiles[0], auth: "ready" }],
      }),
    error("invalid_options"),
  );
});

test("unknown profiles cannot read Object prototype entries or select an executable", (t) => {
  const f = fixture(t);
  for (const providerProfileId of ["missing", "toString", "__proto__"]) {
    assert.throws(
      () => f.config.resolve({ ...f.request, providerProfileId }),
      error("profile_unknown"),
    );
  }
  for (const extra of [
    { model: "override" },
    { executable: "/bin/sh" },
    { contract: "override" },
    { mode: "fixture" },
    { env: {} },
    { auth: "fixture" },
    { contextMcp: {} },
  ]) {
    assert.throws(
      () => f.config.resolve({ ...f.request, ...extra }),
      error("invalid_options"),
    );
  }
});

test("model must be explicitly configured even when auth is unavailable", (t) => {
  const f = fixture(t);
  for (const model of [undefined, "", "  ", "\ud800", "a".repeat(201)]) {
    const config = createManagedProviderConfig({
      ...f.options,
      profiles: [{ ...f.profiles[0], mode: "live", model }],
      mode: "live",
    });
    assert.throws(() => config.resolve(f.request), error("model_unconfigured"));
  }
});

test("fixture is explicit at construction and production cannot downgrade", (t) => {
  const f = fixture(t);
  const { mode, ...production } = f.options;
  const live = createManagedProviderConfig(production);
  assert.throws(() => live.resolve(f.request), error("capability_unavailable"));
  assert.deepEqual(f.config.resolve(f.request), {
    mode: "fixture",
    executable: f.profiles[0].executable,
    cwd: f.workspace,
    model: "fixture-model",
    contractVersion: "v1",
    contract: "Trusted short contract.",
    auth: "fixture",
  });
  assert.throws(
    () => createManagedProviderConfig({ ...f.options, mode: "test" }),
    error("invalid_options"),
  );
});

test("configuration is detached from caller mutation and results cannot rewrite profiles", (t) => {
  const f = fixture(t);
  f.profiles[0].model = "mutated";
  f.profiles[0].mode = "live";
  f.options.authorizedWorkspaces.length = 0;
  const first = f.config.resolve(f.request);
  assert.equal(first.model, "fixture-model");
  try {
    first.model = "override";
  } catch {}
  assert.equal(f.config.resolve(f.request).model, "fixture-model");
});

test("realpath confines cwd to existing authorized directories including symlinks", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.workspace, "nested"));
  symlinkSync(f.workspace, join(f.root, "alias"));
  assert.equal(
    f.config.resolve({
      ...f.request,
      workspacePath: join(f.root, "alias", "nested"),
    }).cwd,
    join(f.workspace, "nested"),
  );
  mkdirSync(join(f.root, "workspace-other"));
  symlinkSync(join(f.root, "workspace-other"), join(f.workspace, "escape"));
  writeFileSync(join(f.workspace, "file"), "synthetic");
  for (const workspacePath of [
    f.root,
    join(f.root, "workspace-other"),
    join(f.workspace, "escape"),
    join(f.workspace, "missing"),
    join(f.workspace, "file"),
    "relative",
  ]) {
    assert.throws(
      () => f.config.resolve({ ...f.request, workspacePath }),
      error("workspace_denied"),
    );
  }
});

test("authorization roots are pinned rather than following a retargeted symlink", (t) => {
  const f = fixture(t);
  const alias = join(f.root, "authorized-alias");
  symlinkSync(f.workspace, alias);
  const config = createManagedProviderConfig({
    ...f.options,
    authorizedWorkspaces: [alias],
  });
  unlinkSync(alias);
  mkdirSync(join(f.root, "outside"));
  symlinkSync(join(f.root, "outside"), alias);
  assert.throws(
    () => config.resolve({ ...f.request, workspacePath: alias }),
    error("workspace_denied"),
  );
});

test("malformed profiles and secrets are rejected with sanitized typed errors", (t) => {
  const f = fixture(t);
  for (const extra of [
    { executable: "relative" },
    { contract: "" },
    { contract: "a".repeat(8193) },
    { contractVersion: "" },
    { token: "synthetic-secret" },
    { mode: "other" },
  ]) {
    assert.throws(
      () =>
        createManagedProviderConfig({
          ...f.options,
          profiles: [{ ...f.profiles[0], ...extra }],
        }),
      error("invalid_options"),
    );
  }
  assert.throws(
    () =>
      createManagedProviderConfig({
        ...f.options,
        profiles: [f.profiles[0], f.profiles[0]],
      }),
    error("invalid_options"),
  );
  assert.throws(
    () =>
      createManagedProviderConfig({ ...f.options, authorizedWorkspaces: [] }),
    error("workspace_denied"),
  );
});

test("capabilities require actual locked version, tools and new read-only ownership", (t) => {
  const { config } = fixture(t);
  assert.equal(
    config.assertCapabilities(capabilities(), identity()),
    undefined,
  );
  for (const patch of [
    { tools: false },
    { ownedThread: false },
    { providerVersion: "0.168.0" },
    { providerVersion: "0.167.0-extra" },
    { images: true },
    { resume: true },
    { tools: "true" },
  ]) {
    assert.throws(
      () =>
        config.assertCapabilities({ ...capabilities(), ...patch }, identity()),
      error("capability_unavailable"),
    );
  }
  for (const key of Object.keys(capabilities())) {
    const c = capabilities();
    delete c[key];
    assert.throws(
      () => config.assertCapabilities(c, identity()),
      error("capability_unavailable"),
    );
  }
  for (const request of [
    undefined,
    { origin: "legacy", accessMode: "read-only" },
    { origin: "new-owned", accessMode: "write" },
    { ...identity(), images: true },
    { ...identity(), resume: true },
  ]) {
    assert.throws(
      () => config.assertCapabilities(capabilities(), request),
      error("capability_unavailable"),
    );
  }
});

test("only current canonical snapshot and reference IDs become submit input", (t) => {
  const { config } = fixture(t);
  const input = snapshot();
  input.references.push({
    messageId: "ref-1",
    version: 1,
    authorizationId: "grant-record",
    authorizationVersion: 2,
  });
  assert.deepEqual(config.buildInput(input), [
    {
      type: "text",
      text: '{"current":{"messageId":"message-1","seq":1,"body":"你好"},"references":[{"messageId":"ref-1","version":1,"authorizationId":"grant-record","authorizationVersion":2}]}',
    },
  ]);
  for (const patch of [
    { history: [] },
    { prompt: "inject" },
    { token: "synthetic-secret" },
    { images: [] },
  ]) {
    assert.throws(
      () => config.buildInput({ ...input, ...patch }),
      error("invalid_input"),
    );
  }
  assert.throws(
    () =>
      config.buildInput({ ...input, current: { ...input.current, body: "" } }),
    error("invalid_input"),
  );
  assert.throws(
    () =>
      config.buildInput({
        ...input,
        references: [{ ...input.references[0], body: "untrusted expansion" }],
      }),
    error("invalid_input"),
  );
  assert.throws(
    () =>
      config.buildInput({
        ...input,
        references: [{ ...input.references[0], messageId: "message-1" }],
      }),
    error("invalid_input"),
  );
  assert.throws(
    () =>
      config.buildInput({
        ...input,
        references: Array(33).fill(input.references[0]),
      }),
    error("invalid_input"),
  );
});

test("128KiB text boundary counts UTF-8 and preserves accepted user text", (t) => {
  const { config } = fixture(t);
  // ASCII envelope is 71 bytes; body brings the actual provider text to 131072.
  const body = "x".repeat(131072 - 71);
  const accepted = config.buildInput(snapshot(body));
  assert.equal(Buffer.byteLength(accepted[0].text), 131072);
  assert.equal(JSON.parse(accepted[0].text).current.body, body);
  assert.throws(
    () => config.buildInput(snapshot(body + "x")),
    error("input_budget"),
  );
  assert.throws(
    () => config.buildInput(snapshot("中".repeat(43691))),
    error("input_budget"),
  );
});

test("JSON escaping of current text counts before the text budget", (t) => {
  const { config } = fixture(t);
  assert.throws(
    () => config.buildInput(snapshot("x" + "\n".repeat(65501))),
    error("input_budget"),
  );
  assert.throws(
    () => config.buildInput(snapshot("x".repeat(200000))),
    error("input_budget"),
  );
});

test("wire JSON escaping counts against the genuine 192KiB builder budget", (t) => {
  const { config } = fixture(t);
  // Text JSON is under 128KiB, but serializing it in text_elements RPC input
  // escapes the backslashes and crosses the adapter's 192KiB aggregate limit.
  assert.throws(
    () => config.buildInput(snapshot("x" + "\\".repeat(50000))),
    error("input_budget"),
  );
  const accepted = config.buildInput(snapshot("x" + "\n".repeat(30000)));
  assert.equal(JSON.parse(accepted[0].text).current.body.length, 30001);
  assert.doesNotThrow(() => buildCodexInput(accepted));
});

test("input gate requires the genuine builder dependency and sanitizes its failures", (t) => {
  const f = fixture(t);
  const { buildCodexInput: unused, ...options } = f.options;
  assert.throws(
    () => createManagedProviderConfig(options),
    error("invalid_options"),
  );
  const config = createManagedProviderConfig({
    ...f.options,
    buildCodexInput() {
      throw Object.assign(new Error("synthetic-secret"), { code: "foreign" });
    },
  });
  assert.throws(() => config.buildInput(snapshot()), error("invalid_input"));
});

test("malformed and sparse canonical references cannot bypass validation", (t) => {
  const { config } = fixture(t);
  for (const references of [
    new Array(1),
    [null],
    [
      {
        messageId: "r",
        version: 2,
        authorizationId: "a",
        authorizationVersion: 1,
      },
    ],
    [
      {
        messageId: "r",
        version: 1,
        authorizationId: "a",
        authorizationVersion: 0,
      },
    ],
  ]) {
    assert.throws(
      () => config.buildInput({ ...snapshot(), references }),
      error("invalid_input"),
    );
  }
  for (const body of [" ", "bad\0text", "bad\ud800text"]) {
    assert.throws(
      () => config.buildInput(snapshot(body)),
      error("invalid_input"),
    );
  }
});

test("UTF-8 text is accepted exactly at the byte boundary without truncation", (t) => {
  const { config } = fixture(t);
  const body = "中".repeat(43667); // 131001 body bytes + 71 envelope bytes.
  assert.equal(
    Buffer.byteLength(config.buildInput(snapshot(body))[0].text),
    131072,
  );
  assert.equal(
    JSON.parse(config.buildInput(snapshot(body))[0].text).current.body,
    body,
  );
  assert.throws(
    () => config.buildInput(snapshot(body + "中")),
    error("input_budget"),
  );
});

test("actual adapter wire budget accepts 192KiB exactly and refuses one extra byte", (t) => {
  const { config } = fixture(t);
  // 132 fixed wire bytes, plus 49119 backslashes escaped twice (4 bytes each).
  const body = "x" + "\\".repeat(49119);
  const accepted = config.buildInput(snapshot(body));
  assert.equal(
    Buffer.byteLength(JSON.stringify(buildCodexInput(accepted))),
    196608,
  );
  assert.equal(JSON.parse(accepted[0].text).current.body, body);
  assert.throws(
    () => config.buildInput(snapshot(body + "x")),
    error("input_budget"),
  );
});
