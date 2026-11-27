// Imported only via the original fork fixture's --import. Fail closed on every
// spawn other than the two reviewed invocations. Neither invokes the native binary.
import { randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { fakeRestrictedStdio } from "../helpers/restricted-auth-stdio.mjs";

const self = fileURLToPath(import.meta.url);
function afterLoginOutcome(trace, next) {
  const marker = trace + ".login-outcome";
  let finished = false;
  const release = () => {
    if (finished || !existsSync(marker)) return;
    finished = true;
    watcher.close();
    next(readFileSync(marker, "utf8"));
  };
  const watcher = watch(dirname(marker), release);
  release();
  return watcher;
}

if (process.argv[1] !== self) {
  const fixtureParams = new URL(import.meta.url).searchParams;
  const mode = fixtureParams.get("dropReply");
  if (
    [
      "past-five",
      "grant-deadline",
      "account-read-deadline",
      "parent-cutoff",
    ].includes(mode)
  ) {
    const now = Date.now;
    Date.now = () =>
      now() +
      (existsSync(fixtureParams.get("trace") + ".deadline")
        ? mode === "account-read-deadline"
          ? 15001
          : mode === "past-five"
            ? 300001
            : 900001
        : 0);
  }
  if (mode === "grant-timers") {
    const trace = fixtureParams.get("trace"),
      now = Date.now,
      nativeTimer = globalThis.setTimeout;
    const timers = [];
    let shifted = false;
    Date.now = () => now() + (shifted ? 900001 : 0);
    globalThis.setTimeout = (cb, delay, ...args) => {
      const handle = nativeTimer(cb, delay, ...args);
      if (delay >= 890000 && delay <= 900000) timers.push({ cb, args, handle });
      return handle;
    };
    const watcher = watch(dirname(trace), () => {
      if (shifted || !existsSync(trace + ".fire-timers")) return;
      shifted = true;
      watcher.close();
      for (const { cb, args, handle } of timers) {
        clearTimeout(handle);
        cb(...args);
      }
    });
    watcher.unref();
  }
  const spawn = childProcess.spawn;
  childProcess.spawn = (path, argv, options) => {
    assert.equal(path, launch.executableIdentity.realpath);
    const probe = argv.length === 1;
    assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
    const child = spawn(
      process.execPath,
      [
        self,
        probe ? "version" : "stdio",
        new URL(import.meta.url).searchParams.get("trace"),
        new URL(import.meta.url).searchParams.get("dropReply") ?? "",
      ],
      options,
    );
    if (!probe && mode === "login-start-write-gate") {
      const trace = fixtureParams.get("trace");
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (data, callback) => {
        if (JSON.parse(data).method !== "account/login/start")
          return write(data, callback);
        const watcher = afterLoginOutcome(trace, () =>
          callback(new Error("Synthetic login pipe failure")),
        );
        child.once("close", () => watcher.close());
        writeFileSync(trace + ".login-started", "");
        return true;
      };
    }
    if (!probe && mode === "parent-cutoff") {
      const trace = fixtureParams.get("trace");
      let pending = "";
      child.stdout.on("data", (chunk) => {
        pending += chunk;
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const frame = JSON.parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          if (!frame.result?.workspaceRouting) continue;
          // Existing data listeners process the real account receipt, then
          // promise continuations reach the still-withheld parent receipt.
          setImmediate(() => {
            writeFileSync(trace + ".deadline", "");
            child.stdout.emit(
              "data",
              Buffer.from(
                JSON.stringify({
                  method: "remoteControl/status/changed",
                  params: {
                    status: "disabled",
                    serverName: "fixture",
                    installationId: "fixture",
                    environmentId: null,
                  },
                }) + "\n",
              ),
            );
          });
        }
      });
    }
    return child;
  };
  syncBuiltinESMExports();
} else if (process.argv[2] === "version") {
  process.stdout.write(launch.versionLine + "\n");
} else {
  assert.equal(process.env.CODEX_HOME, process.env.HOME);
  assert.equal(process.cwd(), join(process.env.HOME, "cwd"));
  const config = await readFile(join(process.env.HOME, "config.toml"), "utf8");
  const endpoint = JSON.parse(/^url = (.+)$/m.exec(config)[1]);
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const trace = {
    push(method) {
      appendFileSync(
        process.argv[3],
        JSON.stringify({ method, home: process.env.HOME }) + "\n",
      );
      if (process.argv[4] === "login-start-gate" && method === "account/login/start")
        writeFileSync(process.argv[3] + ".login-started", "");
      if (
        process.argv[4] === method ||
        (process.argv[4] === "past-five" && method === "account/read")
      )
        process.exit(0);
    },
  };
  function afterChallenge(complete) {
    const marker = process.argv[3] + ".verified";
    let waiting = true;
    function check() {
      if (waiting && existsSync(marker)) {
        waiting = false;
        watcher.close();
        complete();
      }
    }
    const watcher = watch(dirname(marker), check);
    check();
  }
  const fake = fakeRestrictedStdio(
    false,
    { cwd: process.cwd(), env: process.env },
    trace,
    endpoint,
    afterChallenge,
    process.argv[4] === "exit-after-accept" ? randomUUID() : undefined,
  );
  let rejectAccountRead = false;
  let inventories = 0;
  fake.stdout.on("data", (line) => {
    const frame = JSON.parse(line);
    if (process.argv[4] === "login-start-gate" && frame.result?.userCode) {
      afterLoginOutcome(process.argv[3], (outcome) => {
        if (outcome === "fail") process.exit(0);
        if (outcome === "timeout") return;
        const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
        if (outcome === "account-read") {
          rejectAccountRead = true;
          send(frame);
        } else if (outcome === "challenge-invalid") {
          send({ ...frame, result: { ...frame.result, userCode: "" } });
        } else if (outcome === "reply-invalid") {
          send({ id: frame.id, error: { code: "invalid", message: "" } });
        } else if (outcome === "reject-late") {
          send({ id: frame.id, error: { code: -32603, message: "synthetic RPC refusal" } });
          send(frame);
        } else if (outcome === "404") {
          send({ id: frame.id, error: { code: -32600,
            message: "device code login is not enabled for this Codex server. Use the browser login or verify the server URL." } });
        } else {
          assert.ok(["400", "403", "429", "503"].includes(outcome));
          send({ id: frame.id, error: { code: -32603,
            message: "failed to request device code: device code request failed with status " + outcome } });
        }
      });
      return;
    }
    if (frame.result?.data?.[0]?.tools) {
      inventories++;
      if (process.argv[4] === "pre-inventory-rejected" && inventories === 1) {
        delete frame.result;
        frame.error = {code:-32603, message:"synthetic-private-diagnostic"};
      }
      if (process.argv[4] === "invalid-pre-inventory" && inventories === 1)
        delete frame.result.data[0].tools.message_get;
      if (process.argv[4] === "missing-thread-status" && inventories === 2)
        frame.result.data[0].runtimeStatus = null;
    }
    if (frame.result?.thread && process.argv[4] === "thread-rejected") {
      delete frame.result;
      frame.error = {code:-32603, message:"synthetic-private-diagnostic"};
    }
    if (frame.result?.thread && process.argv[4] === "invalid-thread")
      frame.result.sandbox.networkAccess = true;
    if (frame.result && Object.hasOwn(frame.result, "workspaceRouting")) {
      if (process.argv[4] === "wrong-workspace")
        frame.result.workspaceRouting.chatgptAccountId =
          "different-fixture-workspace";
      if (process.argv[4] === "account-read-rejected" || rejectAccountRead) {
        delete frame.result;
        frame.error = {code:-32603, message:"synthetic-sensitive-rpc-error"};
      }
      if (process.argv[4] === "missing-route")
        frame.result.workspaceRouting = null;
      if (process.argv[4] === "account-read-deadline")
        writeFileSync(process.argv[3] + ".deadline", "");
    }
    if (frame.method === "account/login/completed") {
      const mode = process.argv[4];
      if (mode === "past-five" || mode === "grant-deadline")
        writeFileSync(process.argv[3] + ".deadline", "");
      const reasons = {
        "native-poll-timeout": "device auth timed out after 15 minutes",
        "native-poll-http":
          "device auth failed with status 503 Service Unavailable",
        "native-poll-rejected": "device auth failed with status 400 Bad Request",
        "native-other": "synthetic-sensitive-text",
      };
      if (Object.hasOwn(reasons, mode))
        Object.assign(frame.params, { success: false, error: reasons[mode] });
    }
    if (frame.method === "turn/completed" && process.argv[4] === "exit-after-accept") {
      const timer = setInterval(() => {
        if (existsSync(process.argv[3] + ".accepted")) { clearInterval(timer); process.exit(0); }
      }, 10);
      return;
    }
    process.stdout.write(JSON.stringify(frame) + "\n");
    if (frame.method === "turn/started") {
      const mode = process.argv[4];
      const { threadId, turn } = frame.params;
      const emit = (method, params) => process.stdout.write(JSON.stringify({method, params}) + "\n");
      if (mode === "warning-unrecognized" || mode === "warning-repeated") {
        const host = join(dirname(launch.executableIdentity.realpath), "codex-code-mode-host");
        const message = "Code Mode is unavailable because failed to spawn code-mode host " +
          host + ": host executable was not found. Code mode will fail closed; " +
          "enable `features.code_mode_host` and install `codex-code-mode-host`.";
        if (mode === "warning-repeated") emit("warning", { threadId, message });
        emit("warning", { threadId, message: mode === "warning-repeated" ? message : "unqualified warning" });
      }
      if (mode === "usage-negative" || mode === "usage-foreign-turn") {
        const counts = {totalTokens:1,inputTokens:1,cachedInputTokens:0,cacheWriteInputTokens:0,
          outputTokens:mode === "usage-negative" ? -1 : 0, reasoningOutputTokens:0};
        emit("thread/tokenUsage/updated", {threadId, turnId:mode === "usage-foreign-turn" ? "foreign" : turn.id,
          tokenUsage:{total:counts,last:counts,modelContextWindow:null}});
      }
    }
  });
  for await (const line of createInterface({ input: process.stdin }))
    fake.stdin.write(line);
}
