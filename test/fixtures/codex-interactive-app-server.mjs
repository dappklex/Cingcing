#!/usr/bin/env node
// Actual owned offline subprocess. No provider, auth HTTP, account or model.
import { readFile, appendFile, writeFile, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
const { mode = "normal" } = JSON.parse(
  await readFile(".interactive-mode.json", "utf8"),
);
if (process.argv.includes("--version")) {
  if (mode === "hold-version") {
    await writeFile(
      ".interactive-version.json",
      JSON.stringify({ pid: process.pid, home: process.env.CODEX_HOME }),
    );
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.stdout.write("codex-cli 0.167.0\n");
  process.exit(0);
}
const { assertWire, login, account, completed } = await import(
  "./codex-device-auth.mjs"
);
const home = process.env.CODEX_HOME,
  config = await readFile(home + "/config.toml", "utf8");
const workerMode = mode.startsWith("worker-");
const context = workerMode
  ? await (
      await import("./fake-codex-context.mjs")
    ).fakeContext(
      mode === "worker-inventory-foreign"
        ? "context-inventory-extra"
        : mode === "worker-config-foreign"
          ? "context-config-extra"
          : "context-normal",
    )
  : null;
assert.equal(process.env.HOME, home);
assert.match(config, /cli_auth_credentials_store = "ephemeral"/);
assert.deepEqual(process.argv.slice(2), [
  "-c",
  'cli_auth_credentials_store="ephemeral"',
  "-c",
  'forced_login_method="chatgpt"',
  "-c",
  'model_provider="openai"',
  "app-server",
  "--listen",
  "stdio://",
  "--strict-config",
]);
assert.deepEqual(
  Object.keys(process.env)
    .filter((k) => k !== "__CF_USER_TEXT_ENCODING")
    .sort(),
  [
    "CODEX_HOME",
    "HOME",
    "LANG",
    "PATH",
    ...(workerMode ? ["CINGCING_CONTEXT_CAP_TOKEN"] : []),
  ].sort(),
);
await writeFile(
  ".interactive-process.json",
  JSON.stringify({
    pid: process.pid,
    home,
    mode: (await stat(home)).mode & 0o777,
    config,
    startedAt: Date.now(),
  }),
);
if (mode === "worker-slow-open")
  await new Promise((resolve) => setTimeout(resolve, 150));
const send = (x) => process.stdout.write(JSON.stringify(x) + "\n");
if (mode === "late-completion")
  process.on("SIGTERM", () => {
    send(completed());
    setTimeout(() => process.exit(0), 10);
  });
let logged = false,
  reads = 0,
  opened = false,
  turns = 0;
function awaitSyntheticUser(file, patch = {}) {
  let checking = false,
    done = false;
  const timer = setInterval(async () => {
    if (checking || done) return;
    checking = true;
    try {
      await readFile(file);
      if (!done) {
        done = true;
        clearInterval(timer);
        logged = true;
        const event = completed(patch);
        assertWire("serverNotifications", event);
        send(event);
      }
    } catch {
    } finally {
      checking = false;
    }
  }, 5);
}

const turn = (id, status = "inProgress") => ({
  id,
  status,
  items:
    status === "completed"
      ? [
          {
            id: "answer-" + id,
            type: "agentMessage",
            phase: "final_answer",
            text: "answer " + id,
          },
        ]
      : [],
  itemsView: "full",
  error: null,
});
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  await appendFile(".interactive-trace.jsonl", JSON.stringify(m) + "\n");
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize")
    reply({
      userAgent: "fake/0.167.0",
      codexHome: home,
      platformFamily: "unix",
      platformOs: "macos",
    });
  else if (m.method === "initialized") {
  } else if (m.method === "config/read") {
    assert.equal(m.params.cwd, process.cwd());
    assert.equal(m.params.includeLayers, false);
    reads++;
    if (mode === "hold-config") continue;
    const result = {
      config: {
        ...(context ? context.config().config : {}),
        cli_auth_credentials_store:
          mode === "file-policy" || (logged && mode === "late-policy")
            ? "file"
            : "ephemeral",
        forced_login_method: "chatgpt",
        model_provider: mode === "foreign-provider" ? "foreign" : "openai",
      },
      origins: {},
      layers: null,
    };
    const mcpMode =
      /^mcp-(pre|post)-(enabled|disabled|null|array|string|number|empty)$/.exec(
        mode,
      );
    if (mcpMode && (mcpMode[1] === "pre" || logged)) {
      result.config.mcp_servers = {
        enabled: {
          foreign: { command: "/fake/never-executed", enabled: true },
        },
        disabled: {
          foreign: { command: "/fake/never-executed", enabled: false },
        },
        null: null,
        array: [],
        string: "foreign",
        number: 1,
        empty: {},
      }[mcpMode[2]];
    }
    assertWire("response:config/read", result);
    reply(result);
  } else if (m.method === "configRequirements/read") {
    const result = {
      requirements: {
        cliAuthCredentialsStore: mode === "required-keyring" ? "keyring" : null,
        allowedLoginMethods: mode === "denied-login" ? ["api"] : ["chatgpt"],
        modelProvider: null,
      },
    };
    assertWire("response:configRequirements/read", result);
    reply(result);
  } else if (m.method === "account/login/start") {
    assert.ok(reads > 0);
    assertWire("clientRequests", m);
    if (mode === "lost-start") continue;
    const v = login();
    assertWire("response:account/login/start", v);
    reply(v);
    if (
      [
        "hold-login",
        "late-completion",
        "authority-completion",
        "worker-hold-login",
      ].includes(mode)
    ) {
      if (mode === "authority-completion")
        awaitSyntheticUser(".interactive-release");
      continue;
    }
    awaitSyntheticUser(
      ".interactive-user-verified",
      mode === "foreign-login"
        ? { loginId: "22222222-2222-4222-8222-222222222222" }
        : {},
    );
  } else if (m.method === "account/read") {
    const result = account();
    if (workerMode) {
      result.account.planType = "plus";
      result.account.workspaceName = "fixture-workspace";
    }
    if (mode === "wrong-account" || mode === "worker-wrong-account")
      result.account.email = "other@example.invalid";
    assertWire("response:account/read", result);
    reply(result);
  } else if (m.method === "mcpServerStatus/list" && context) {
    if (!opened)
      await context.start((method, params) => send({ method, params }));
    reply(context.inventory());
  } else if (m.method === "account/login/cancel") {
    assertWire("clientRequests", m);
    reply({ status: "canceled" });
  } else if (m.method === "thread/start") {
    assert.ok(logged && reads >= 2 && !opened);
    opened = true;
    reply({
      thread: {
        id: "owned-thread",
        cwd: process.cwd(),
        model: "fixture-model-fixed",
        cliVersion: "0.167.0",
        forkedFromId: null,
        parentThreadId: null,
        ephemeral: true,
        turns: [],
      },
      cwd: process.cwd(),
      model: "fixture-model-fixed",
      modelProvider: "openai",
      approvalPolicy: "never",
      sandbox: { type: "readOnly", networkAccess: false },
    });
  } else if (m.method === "turn/start") {
    assert.ok(opened && m.params.threadId === "owned-thread");
    const id = "turn-" + ++turns;
    reply({ turn: turn(id) });
    send({
      method: "turn/started",
      params: { threadId: "owned-thread", turn: turn(id) },
    });
    if (mode === "worker-hold-turn") continue;
    const toolItems = context
      ? await context.turn({
          notify: (method, params) => send({ method, params }),
          id,
        })
      : [];
    if (workerMode && toolItems.some((i) => i.status !== "completed"))
      throw Error("fixture MCP receipt missing");
    const done = turn(id, "completed");
    done.items.unshift(...toolItems);
    send({
      method: "turn/completed",
      params: { threadId: "owned-thread", turn: done },
    });
  } else throw Error("unsupported private fake method");
}
