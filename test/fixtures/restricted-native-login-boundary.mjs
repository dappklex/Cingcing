// Test preload used only by the isolated Context fork. The measured process
// handles startup and policy reads. Login, account and model RPCs stay local.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
  watch,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Transform } from "node:stream";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { fakeRestrictedStdio } from "../helpers/restricted-auth-stdio.mjs";

const params = new URL(import.meta.url).searchParams;
const trace = params.get("trace");
// A test can suppress only this read of the original operation link. All
// charge, submit, terminal and delivery transactions still use real SQLite.
const originalPrepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...args) {
  const missing = trace + ".missing-operation-read";
  if (
    /^\s*SELECT\b/i.test(sql) &&
    /\bFROM\s+managed_owner_successor_operations\b/i.test(sql) &&
    existsSync(missing)
  ) {
    appendFileSync(missing + ".observed", "read failed\n");
    throw Error("Synthetic operation-link read failure");
  }
  return Reflect.apply(originalPrepare, this, [sql, ...args]);
};
const spawn = childProcess.spawn;
const policy =
  '(version 1)(allow default)(deny network*)(deny file-read* (subpath "/Users/shuli/.codex"))';
childProcess.spawn = (path, argv, options) => {
  assert.equal(path, launch.executableIdentity.realpath);
  const probe = argv.length === 1;
  assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
  const nativeOpen = params.get("open") === "native";
  const wireLab = params.get("wireLab");
  function postLab(name, data) {
    const path = join(wireLab, name);
    writeFileSync(path + ".tmp", JSON.stringify(data), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(path + ".tmp", path);
  }
  const home = options.env.CODEX_HOME;
  assert.equal(options.env.HOME, home);
  assert.equal(options.cwd, join(home, "cwd"));
  let endpoint;
  if (!probe) {
    const config = readFileSync(join(home, "config.toml"), "utf8");
    endpoint = JSON.parse(/^url = (.+)$/m.exec(config)[1]);
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  }
  const localMcp =
    nativeOpen && endpoint
      ? `(allow network-outbound (remote ip "localhost:${new URL(endpoint).port}"))`
      : "";
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", policy + localMcp, path, ...argv],
    options,
  );
  if (probe) return child;
  let fake;
  function afterMarker(suffix, next) {
    const marker = trace + suffix;
    let finished = false;
    const watcher = watch(dirname(marker), verify);
    child.once("close", () => watcher.close());
    function verify() {
      if (finished || !existsSync(marker)) return;
      finished = true;
      watcher.close();
      next();
    }
    verify();
  }
  const startStandIn = () =>
    fakeRestrictedStdio(false, options, [], endpoint, (complete) => {
      if (params.get("lose") !== "account/login/start")
        afterMarker(".verified", complete);
    });
  const native = child.stdout;
  const pendingNative = new Map();
  if (nativeOpen) {
    let pending = "";
    native.on("data", (chunk) => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        const method = pendingNative.get(frame.id);
        pendingNative.delete(frame.id);
        const row = {
          method: method ?? frame.method,
          port: "native-read",
          pid: child.pid,
        };
        if (method === "mcpServerStatus/list") {
          row.runtimeStatus = frame.result?.data?.[0]?.runtimeStatus;
          row.toolCount = Object.keys(
            frame.result?.data?.[0]?.tools ?? {},
          ).length;
        }
        if (method || frame.method)
          appendFileSync(trace, JSON.stringify(row) + "\n");
      }
    });
  }
  const combined = new PassThrough();
  // One injected malformed initialization reply gives the predecessor the
  // retained pre-login failure shape without writing a device request. Its
  // existing trace prevents reinjecting the fault into the successor process.
  if (params.get("dropReply") === "initialize" && !existsSync(trace)) {
    let pending = "";
    native
      .pipe(
        new Transform({
          transform(chunk, _encoding, done) {
            pending += chunk;
            let newline;
            while ((newline = pending.indexOf("\n")) >= 0) {
              const frame = JSON.parse(pending.slice(0, newline));
              pending = pending.slice(newline + 1);
              if (Object.hasOwn(frame, "result"))
                frame.fixturePreloginFault = true;
              this.push(JSON.stringify(frame) + "\n");
            }
            done();
          },
        }),
      )
      .pipe(combined);
  } else {
    native.pipe(combined);
  }
  child.stdout = combined;
  const write = child.stdin.write.bind(child.stdin);
  // Query the same fixture database immediately before returning a synthetic
  // provider response. These reads cannot create either external permission.
  const sql = new DatabaseSync(params.get("ledger"), { readOnly: true });
  let loginSeen = false;
  let turnWrites = 0;
  child.stdin.write = (data, ...args) => {
    const { method, id, params: rpcParams } = JSON.parse(data);
    const nativeMethod =
      [
        "initialize",
        "initialized",
        "config/read",
        "configRequirements/read",
      ].includes(method) ||
      (nativeOpen && ["mcpServerStatus/list", "thread/start"].includes(method));
    const entry = {
      method,
      home,
      pid: child.pid,
      port: nativeMethod ? "native" : "stand-in",
    };
    if (nativeMethod) {
      if (wireLab && method === "thread/start")
        postLab("thread-request.json", rpcParams);
      if (nativeOpen && id !== undefined) pendingNative.set(id, method);
      appendFileSync(trace, JSON.stringify(entry) + "\n");
      return write(data, ...args);
    }
    if (nativeOpen && !wireLab && method === "turn/start") {
      appendFileSync(trace, JSON.stringify({ method, port: "blocked" }) + "\n");
      throw Error("No model submission in native-open fixture");
    }
    if (!loginSeen) {
      assert.equal(method, "account/login/start");
      const charged = sql
        .prepare(
          `
        SELECT b.enrollment, b.launch FROM managed_restricted_logins b
        JOIN managed_processes p ON p.launch=b.launch
        WHERE p.pid=? AND p.role='app-server' AND p.exit_receipt IS NULL`,
        )
        .all(child.pid);
      assert.equal(charged.length, 1);
      entry.loginEnrollment = charged[0].enrollment;
      loginSeen = true;
      fake = startStandIn();
      fake.stdout.pipe(combined, { end: false });
    }
    assert.ok(
      [
        "account/login/start",
        "account/read",
        "mcpServerStatus/list",
        "thread/start",
        "turn/start",
      ].includes(method),
    );
    if (method === "turn/start") {
      turnWrites++;
      const charged = sql
        .prepare(
          `
        SELECT d.id AS dispatch, d.source_key AS source, t.submission_id AS submission
        FROM managed_processes p JOIN managed_dispatches d ON d.launch=p.launch
        JOIN managed_turns t ON t.task=d.task AND t.message=d.message AND t.session=d.session
        WHERE p.pid=? AND p.role='app-server' AND p.exit_receipt IS NULL
          AND t.status='submitting' AND t.submission_id IS NOT NULL`,
        )
        .all(child.pid);
      assert.equal(charged.length, 1);
      Object.assign(entry, charged[0]);
    }
    appendFileSync(trace, JSON.stringify(entry) + "\n");
    if (wireLab && method === "turn/start") {
      const reply = join(wireLab, "turn-" + turnWrites + ".reply");
      const round = turnWrites;
      const mcpRequest = join(wireLab, "mcp-" + round + ".request");
      let toolStarted = false;
      async function callSelectedTool() {
        const { current } = JSON.parse(rpcParams.input[0].text);
        const tool = JSON.parse(readFileSync(mcpRequest, "utf8"));
        assert.deepEqual(
          tool,
          round === 1
            ? {
                name: "message_get",
                arguments: { messageId: current.messageId },
              }
            : { name: "conversation_read", arguments: {} },
        );
        // Only these two synthetic requests reach the actual Context HTTP port.
        // Its scoped bearer stays inside this private test fork.
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(4000),
          headers: {
            authorization: "Bearer " + options.env.CINGCING_CONTEXT_CAP_TOKEN,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: round,
            method: "tools/call",
            params: tool,
          }),
        });
        assert.equal(response.status, 200);
        const { result } = await response.json();
        assert.ok(result && !result.isError);
        if (round === 1)
          assert.equal(result.structuredContent.body, current.body);
        else
          assert.ok(
            result.structuredContent.items.some(
              (item) => item.body === current.body,
            ),
          );
        postLab("mcp-" + round + ".reply", result);
      }
      const watcher = watch(wireLab, () => {
        if (!toolStarted && existsSync(mcpRequest)) {
          toolStarted = true;
          callSelectedTool().catch(() => child.kill("SIGTERM"));
        }
        deliver();
      });
      const timer = setTimeout(() => {
        watcher.close();
        child.kill("SIGTERM");
      }, 9000);
      const stop = () => {
        watcher.close();
        clearTimeout(timer);
      };
      child.once("close", stop);
      async function deliver() {
        if (!existsSync(reply)) return;
        stop();
        child.off("close", stop);
        const result = JSON.parse(readFileSync(reply, "utf8"));
        const faultFile = join(wireLab, "fault");
        const fault = existsSync(faultFile) ? readFileSync(faultFile, "utf8") : null;
        if (!fault && round === 1 && !existsSync(join(wireLab, "r9-control"))) {
          const quota = result.frames.find(f => f.method === "account/rateLimits/updated");
          assert.ok(quota);
          combined.write(JSON.stringify(quota) + "\n"); // Auth sealed, before the turn ACK.
        }
        for (const frame of result.frames) {
          if (Object.hasOwn(frame, "id")) {
            assert.equal(frame.id, result.rpcId);
            frame.id = id;
          }
          if (Object.hasOwn(frame.params ?? {}, "threadId")) {
            assert.equal(frame.params.threadId, result.thread);
            frame.params.threadId = rpcParams.threadId;
          }
          if (round === 1 && frame.method === "account/rateLimits/updated") {
            if (fault === "unknown") {
              combined.write(JSON.stringify({method:"fixture/unknown", params:{threadId:rpcParams.threadId,turnId:result.frames.find(f=>f.result?.turn).result.turn.id}}) + "\n");
            } else if (fault === "malformed") {
              combined.write(JSON.stringify({...frame, params:{rateLimits:{}}}) + "\n");
            } else if (fault === "eof") {
              native.unpipe(combined);
              fake.stdout.unpipe(combined);
              combined.end();
              postLab("late-terminal.json", {arrivedAtLab:result.frames.some(f=>f.method==="turn/completed"), pipeClosed:true});
              break;
            }
          }
          combined.write(JSON.stringify(frame) + "\n");
          // A real ACK can already be durable when the next native frame arrives.
          await new Promise(resolve => setImmediate(resolve));
          if (frame.result?.turn && round === 1) {
            const deadline = performance.now() + 5000;
            while (!existsSync(join(wireLab, "accepted-observed")) && performance.now() < deadline)
              await new Promise(resolve => setTimeout(resolve, 5));
            assert.ok(existsSync(join(wireLab, "accepted-observed")));
          }
          if (child.killed) {
            const late = result.frames.find(f=>f.method === "turn/completed");
            if (late && frame !== late) {
              combined.write(JSON.stringify({...late,params:{...late.params,threadId:rpcParams.threadId}}) + "\n");
              postLab("late-terminal.json", {arrivedAtLab:true, afterFence:true});
            }
            postLab("turn-" + round + ".refused", {
              frame: frame.method ?? "turn/start response",
            });
            break;
          }
        }
      }
      postLab("turn-" + turnWrites + ".request", rpcParams);
      return true;
    }
    if (
      method === "turn/start" &&
      turnWrites === 2 &&
      params.has("holdSecondSubmit")
    ) {
      afterMarker(".return-second", () => fake.stdin.write(data, ...args));
      return true;
    }
    if (params.get("lose") === method) {
      // The stand-in receives the already charged request but its answer is lost.
      fake.stdout.unpipe(combined);
      const written = fake.stdin.write(data, ...args);
      child.kill("SIGTERM");
      return written;
    }
    return fake.stdin.write(data, ...args);
  };
  child.once("close", () => {
    sql.close();
    fake?.stdin.end();
    fake?.stdout.unpipe(combined);
  });
  return child;
};
syncBuiltinESMExports();
