#!/usr/bin/env node
// Real subprocess protocol peer for tests; never launches a model or other tool.
import {
  readFile,
  appendFile,
  writeFile,
  stat,
  rename,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { join } from "node:path";
import Ajv from "ajv";
const fixtureDirectory =
  process.argv
    .find((arg) => arg.startsWith("--vision-fixture="))
    ?.slice("--vision-fixture=".length) ?? ".";
const mode = JSON.parse(
  await readFile(join(fixtureDirectory, ".fake-mode.json"), "utf8"),
).mode;
const vision = mode.startsWith("vision-codex172");
const wire170 = mode.startsWith("context-codex170");
const fixtureVersion = vision ? "0.172.0" : wire170 ? "0.170.0" : "0.167.0";
const fixtureModel = wire170 || vision ? "gpt-6.1-sol" : "fake-model";
const fixtureProvider = vision
  ? "cingcing_openai_vision"
  : wire170
    ? "openai"
    : "fake";
if (process.argv.includes("--version")) {
  if (mode.startsWith("context-"))
    await writeFile(
      ".fake-version-env.json",
      JSON.stringify(Object.keys(process.env)),
    );
  if (mode.startsWith("version-")) {
    const descendant =
      mode === "version-inherited-pipes"
        ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: ["ignore", process.stdout, process.stderr],
          })
        : undefined;
    await writeFile(
      ".fake-probe.tmp",
      JSON.stringify({
        pid: process.pid,
        home: process.env.CODEX_HOME,
        descendantPid: descendant?.pid,
      }),
    );
    await rename(".fake-probe.tmp", ".fake-probe.json");
    process.on("SIGTERM", () => {
      void appendFile(".fake-probe-term", "term\n");
    });
    if (mode === "version-stdout-budget")
      process.stdout.write("FAKE_PRIVATE_VERSION".repeat(500));
    if (mode === "version-stderr-budget")
      process.stderr.write("FAKE_PRIVATE_VERSION".repeat(500));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.stdout.write(
    mode === "wrong-version" || mode === "context-codex170-wrong-version"
      ? "codex-cli 0.168.0\n"
      : `codex-cli ${fixtureVersion}\n`,
  );
  process.exit(0);
}
if (mode === "stubborn") process.on("SIGTERM", () => {});
const schema = JSON.parse(
  await readFile(
    new URL("codex-0.167.0-contract.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(schema, "official");
const validators = new Map();
function check(name, value) {
  if (!validators.has(name))
    validators.set(
      name,
      ajv.compile({ $ref: `official#/definitions/${name}` }),
    );
  if (!validators.get(name)(value))
    throw new Error("fake peer schema mismatch: " + name);
}
const context = mode.startsWith("context-")
  ? await (await import("./fake-codex-context.mjs")).fakeContext(mode)
  : null;
await writeFile(
  ".fake-process.json",
  JSON.stringify({
    pid: process.pid,
    envKeys: Object.keys(process.env),
    home: process.env.CODEX_HOME,
    homeMode: (await stat(process.env.CODEX_HOME)).mode & 0o777,
    ...(context ? { argv: process.argv, config: context.source } : {}),
  }),
);
const send = (value) => {
  const paramsMode =
    /^context-unclassified-(completion|status|error|startup|progress|item)-(item|delta|turn|message)-(small|large)$/.exec(
      mode,
    );
  if (paramsMode) {
    const [, event, field, size] = paramsMode;
    const text = "x".repeat(size === "large" ? 200000 : 32);
    const extra =
      field === "turn"
        ? { items: [{ unclassified: text }] }
        : field === "item"
          ? { unclassified: text }
          : text;
    if (
      (event === "completion" && value.method === "turn/completed") ||
      (event === "progress" && value.method === "item/mcpToolCall/progress") ||
      (event === "item" && value.method === "item/started")
    )
      value.params[field] = extra;
    if (
      value.method === "turn/started" &&
      ["status", "error", "startup"].includes(event)
    ) {
      const method = {
        status: "thread/status/changed",
        error: "error",
        startup: "mcpServer/startupStatus/updated",
      }[event];
      const params =
        event === "status"
          ? { threadId: "owned-thread", status: { type: "active" } }
          : event === "error"
            ? {
                threadId: "owned-thread",
                turnId: "turn-1",
                willRetry: false,
                error: { message: "FAKE_ERROR" },
              }
            : {
                threadId: "owned-thread",
                name: "cingcing_context",
                status: "ready",
                error: null,
                failureReason: null,
              };
      params[field] = extra;
      process.stdout.write(JSON.stringify({ method, params }) + "\n");
    }
  }

  const snapshotMode =
    /^context-snapshot-(ack|started)-(inProgress|completed|failed)-(same|args|outcome)$/.exec(
      mode,
    );
  if (snapshotMode) {
    const [, path, status, conflict] = snapshotMode;
    const initial = {
      type: "mcpToolCall",
      id: "context-turn-1",
      server: "cingcing_context",
      tool: "conversation_read",
      status,
      arguments: {},
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: true,
      result: status === "completed" ? { content: [] } : null,
      error: status === "failed" ? { message: "FAKE_SNAPSHOT_ERROR" } : null,
      durationMs: null,
    };
    if (status === "inProgress" && conflict === "args")
      initial.arguments = { limit: 1 };
    if (
      (path === "ack" && value.result?.turn) ||
      (path === "started" && value.method === "turn/started")
    )
      (value.result?.turn ?? value.params.turn).items = [initial];
    if (status !== "inProgress") {
      if (
        value.method?.startsWith("item/") &&
        value.params?.item?.type === "mcpToolCall"
      )
        return;
      if (value.method === "item/mcpToolCall/progress") return;
      if (value.method === "turn/completed") {
        const terminal = structuredClone(initial);
        if (conflict === "args") terminal.arguments = { limit: 1 };
        if (conflict === "outcome") {
          if (status === "failed")
            terminal.error.message = "FAKE_CHANGED_ERROR";
          else
            terminal.result.content = [
              { type: "text", text: "FAKE_CHANGED_RESULT" },
            ];
        }
        value.params.turn.items = [
          terminal,
          ...value.params.turn.items.filter((i) => i.type !== "mcpToolCall"),
        ];
      }
    }
  }
  const rootMode =
    /^root-envelope-(ack|completed)-(0|131071|131072|131073|200000)$/.exec(
      mode,
    );
  if (
    rootMode &&
    ((rootMode[1] === "ack" && value.result?.turn) ||
      (rootMode[1] === "completed" && value.method === "turn/completed"))
  )
    value.extraPadding = "x".repeat(Number(rootMode[2]));
  if (mode === "context-review-open-failure" && value.result?.data) {
    return process.stdout.write(
      JSON.stringify(value) +
        "\n" +
        JSON.stringify({
          method: "thread/status/changed",
          params: { threadId: "other-thread", status: { type: "idle" } },
        }) +
        "\n",
    );
  }
  if (mode === "context-review-snapshot-conflict" && value.result?.turn) {
    value.result.turn.items = [
      {
        type: "mcpToolCall",
        id: "context-" + value.result.turn.id,
        server: "cingcing_context",
        tool: "conversation_read",
        status: "inProgress",
        arguments: { limit: 1 },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: true,
        result: null,
        error: null,
        durationMs: null,
      },
    ];
  }
  if (mode === "review-top-envelope" && value.method === "turn/completed")
    value.extraPadding = "x".repeat(200000);
  return process.stdout.write(JSON.stringify(value) + "\n");
};
const notify = (method, params) => send({ method, params });
const turn = (id, status = "inProgress", text) => ({
  id,
  rootTurnId: id,
  items:
    text === undefined
      ? []
      : [
          {
            type: "agentMessage",
            id: "answer-" + id,
            text,
            phase: "final_answer",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        ],
  itemsView: "full",
  status,
  error:
    status === "failed"
      ? {
          message: "FAKE_PRIVATE_ERROR",
          codexErrorInfo: null,
          additionalDetails: null,
          misalignment: null,
        }
      : null,
  startedAt: 1,
  completedAt: status === "inProgress" ? null : 2,
  durationMs: null,
});
let initialized = false,
  opened = false,
  turns = 0;
const reordered = [];
const thread = () => ({
  id: "owned-thread",
  sessionId: "owned-session",
  forkedFromId: null,
  parentThreadId: null,
  preview: "",
  ephemeral: true,
  section: null,
  sectionEnteredAt: null,
  projectId: null,
  historyMode: "paginated",
  modelProvider: fixtureProvider,
  model: fixtureModel,
  reasoningEffort: null,
  createdAt: 1,
  updatedAt: 1,
  recencyAt: null,
  status: { type: "idle" },
  path: null,
  cwd: process.cwd(),
  cliVersion: fixtureVersion,
  originator: "cingcing",
  source: { custom: "cingcing" },
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  check("JSONRPCMessage", message);
  await appendFile(
    join(fixtureDirectory, ".fake-trace.jsonl"),
    JSON.stringify(message) + "\n",
  );
  if (mode === "out-of-order") {
    reordered.push(message);
    if (reordered.length === 2)
      for (const request of reordered.reverse())
        send({ id: request.id, result: { method: request.method } });
    continue;
  }
  if (message.method === "initialize") {
    check("InitializeParams", message.params);
    if (mode === "init-timeout") continue;
    if (mode === "broken-init") {
      process.stdout.write("broken\n");
      continue;
    }
    const result = {
      userAgent: "fake/" + fixtureVersion,
      codexHome: process.env.CODEX_HOME,
      platformFamily: "unix",
      platformOs: "macos",
    };
    check("InitializeResponse", result);
    send({ id: mode === "wrong-id" ? "foreign" : message.id, result });
  } else if (message.method === "initialized") {
    initialized = true;
  } else if (message.method === "config/read" && context) {
    const { checkContextSchema } = await import("./fake-codex-context.mjs");
    checkContextSchema("ConfigReadParams", message.params);
    const result = context.config();
    checkContextSchema("ConfigReadResponse", result);
    send({ id: message.id, result });
  } else if (message.method === "mcpServerStatus/list" && context) {
    const { checkContextSchema } = await import("./fake-codex-context.mjs");
    checkContextSchema("ListMcpServerStatusParams", message.params);
    const result = context.inventory();
    checkContextSchema("ListMcpServerStatusResponse", result);
    send({ id: message.id, result });
  } else if (message.method === "thread/start") {
    if (!initialized || opened)
      throw new Error("fake peer handshake violation");
    check("ThreadStartParams", message.params);
    opened = true;
    await context?.start(notify);
    const result = {
      thread: thread(),
      model: fixtureModel,
      modelProvider: fixtureProvider,
      serviceTier: null,
      disabledPluginIds: [],
      cwd: process.cwd(),
      instructionSources: [],
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "readOnly", networkAccess: false },
      reasoningEffort: null,
    };
    if (mode === "inherited-thread")
      result.thread.forkedFromId = "existing-private-thread";
    if (mode === "wrong-model" || mode === "context-codex170-wrong-model")
      result.model = "unrequested-model";
    if (mode === "context-codex170-wrong-sandbox")
      result.sandbox.networkAccess = true;
    if (mode === "context-codex170-wrong-provider")
      result.modelProvider = "other";
    check("ThreadStartResponse", result);
    if (mode === "thread-notifications") {
      notify("thread/started", { thread: thread() });
      notify("thread/status/changed", {
        threadId: "owned-thread",
        status: { type: "idle" },
      });
    }
    send({ id: message.id, result });
  } else if (message.method === "turn/start") {
    check("TurnStartParams", message.params);
    if (!opened || message.params.threadId !== "owned-thread")
      throw new Error("fake peer ownership violation");
    const id = mode === "reused-turn" ? (turns++, "turn-1") : "turn-" + ++turns,
      params = { threadId: "owned-thread", turn: turn(id) };
    check("TurnStartedNotification", params);
    if (mode === "early-completion") {
      notify("turn/started", params);
      notify("turn/completed", {
        threadId: "owned-thread",
        turn: turn(id, "completed", "early result"),
      });
      send({ id: message.id, result: { turn: turn(id) } });
      continue;
    }
    if (mode === "exit") process.exit(3);
    if (mode === "partial") {
      process.stdout.write('{"unfinished":');
      process.exit(0);
    }
    if (mode === "invalid-utf8") {
      process.stdout.write(Buffer.from([255, 10]));
      continue;
    }
    if (mode === "oversized") {
      process.stdout.write("x".repeat(1024 * 1024 + 1));
      continue;
    }
    if (mode === "stderr")
      process.stderr.write("FAKE_PRIVATE_TOKEN".repeat(100000));
    if (mode === "request-timeout" || mode === "vision-codex172-lose") continue;
    if (mode === "early-events") notify("turn/started", params);
    send({ id: message.id, result: { turn: turn(id) } });
    if (!["early-events", "no-start"].includes(mode))
      notify("turn/started", params);
    if (context) {
      const items = await context.turn({ notify, id });
      const done = {
        threadId: "owned-thread",
        turn: turn(id, "completed", "result " + turns),
      };
      done.turn.items.unshift(...items);
      if (wire170 || mode === "context-legacy-new-count") {
        const completed = {
          threadId: "owned-thread",
          turnId: id,
          item: done.turn.items.at(-1),
          completedAtMs: 2000,
        };
        check("ItemCompletedNotification", completed);
        notify("item/completed", {
          ...completed,
          ...(mode === "context-codex170-count-alias"
            ? { content_token_count: 4 }
            : {
                contentTokenCount:
                  mode === "context-codex170-invalid-count"
                    ? -1
                    : turns === 1
                      ? 4
                      : null,
              }),
        });
      }
      if (mode === "context-tool-item-reuse") {
        const answer = { ...done.turn.items.at(-1), id: items[0].id };
        notify("item/completed", {
          threadId: "owned-thread",
          turnId: id,
          item: answer,
          completedAtMs: 2000,
        });
        done.turn.items = [];
        done.turn.itemsView = "notLoaded";
      }
      check("TurnCompletedNotification", done);
      notify("turn/completed", done);
      continue;
    }
    if (
      ["turn-timeout", "hold", "stubborn", "vision-codex172-hold"].includes(
        mode,
      )
    )
      continue;
    if (mode === "unknown-event") {
      notify("future/completed", params);
      continue;
    }
    if (mode === "server-request") {
      send({
        id: "tool-request",
        method: "item/tool/call",
        params: { token: "FAKE_PRIVATE_TOKEN" },
      });
      continue;
    }
    if (mode === "rpc-error") {
      send({
        id: message.id,
        error: { code: -1, message: "FAKE_PRIVATE_TOKEN" },
      });
      continue;
    }
    if (mode === "duplicate-id") {
      send({ id: message.id, result: { turn: turn(id) } });
      continue;
    }
    const status = ["failed", "duplicate-item-failed"].includes(mode)
      ? "failed"
      : ["interrupted", "duplicate-item-interrupted"].includes(mode)
        ? "interrupted"
        : "completed";
    const done = {
      threadId:
        mode === "foreign-thread" ? "other-private-thread" : "owned-thread",
      turn: turn(
        mode === "foreign-turn" ? "other-turn" : id,
        status,
        "result " + turns,
      ),
    };
    if (mode === "unknown-item") done.turn.items[0].type = "future-output";
    if (mode === "unknown-protocol") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "3.0",
          method: "turn/completed",
          params: done,
        }) + "\n",
      );
      continue;
    }
    if (mode === "unknown-status") done.turn.status = "future-completed";
    if (mode === "contradiction")
      done.turn.error = { message: "FAKE_PRIVATE_TOKEN" };
    if (!["unknown-status", "contradiction", "unknown-item"].includes(mode))
      check("TurnCompletedNotification", done);
    if (mode === "fragmented") {
      done.turn.items[0].text = "结论";
      const data = Buffer.from(
        JSON.stringify({ method: "turn/completed", params: done }) + "\n",
      );
      const split = data.indexOf(Buffer.from("结")) + 1;
      process.stdout.write(data.subarray(0, split));
      setTimeout(() => process.stdout.write(data.subarray(split)), 10);
      continue;
    }
    const finish = () => notify("turn/completed", done);
    if (mode.startsWith("final-") || mode.startsWith("duplicate-item-")) {
      const item = done.turn.items[0];
      const completed = {
        threadId: "owned-thread",
        turnId: id,
        item,
        completedAtMs: 2000,
      };
      check("ItemCompletedNotification", completed);
      notify("item/completed", completed);
      if (mode === "final-phase-conflict")
        done.turn.items[0] = { ...item, phase: "commentary" };
      if (mode === "final-type-conflict")
        done.turn.items[0] = { type: "plan", id: item.id, text: item.text };
      if (mode === "final-text-conflict")
        done.turn.items[0] = { ...item, text: "conflicting result" };
      if (
        [
          "duplicate-item-final",
          "duplicate-item-failed",
          "duplicate-item-interrupted",
        ].includes(mode)
      )
        done.turn.items.push({ ...item });
      if (["duplicate-item-plan", "duplicate-item-summary"].includes(mode))
        done.turn.items.push(
          { type: "plan", id: "plan-1", text: "plan" },
          { type: "plan", id: "plan-1", text: "plan" },
        );
      if (mode === "duplicate-item-summary") done.turn.itemsView = "summary";
      check("TurnCompletedNotification", done);
      finish();
      continue;
    }
    if (["item-events", "delta-only", "missing-item"].includes(mode)) {
      const item = done.turn.items[0];
      notify("item/started", {
        threadId: "owned-thread",
        turnId: id,
        item: { ...item, text: "" },
        startedAtMs: 1000,
      });
      notify("item/agentMessage/delta", {
        threadId: "owned-thread",
        turnId: id,
        itemId: item.id,
        delta: "partial FAKE_PRIVATE_TOKEN",
      });
      if (mode !== "delta-only") {
        const completed = {
          threadId: "owned-thread",
          turnId: id,
          item,
          completedAtMs: 2000,
        };
        check("ItemCompletedNotification", completed);
        notify("item/completed", completed);
      }
      done.turn.items = [];
      done.turn.itemsView = mode === "missing-item" ? "full" : "notLoaded";
      finish();
      continue;
    }
    if (mode === "delay") setTimeout(finish, 100);
    else finish();
  }
}
