// Local test preload only. The real binary may only exchange initialization and
// policy RPCs. A login write is recorded as withheld before touching the pipe.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { Transform } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";

const query = new URL(import.meta.url).searchParams;
const trace = query.get("trace");
const fault = query.get("dropReply");
function alter(frame, method) {
  const before = JSON.stringify(frame);
  if (frame.method === "remoteControl/status/changed") {
    if (fault === "invalid-timestamp") frame.emittedAtMs = "0";
    if (fault === "extra-envelope") frame.unrecognized = true;
    if (fault === "active-remote") frame.params.status = "connected";
  }
  if (method === "initialize" && fault === "timestamped-response")
    frame.emittedAtMs = 42;
  if (method === "config/read" && frame.result) {
    if (fault === "foreign-environment")
      frame.result.config.mcp_servers.cingcing_context.environment_id = "other";
    if (fault === "foreign-base")
      frame.result.config.chatgpt_base_url = "https://example.invalid/";
    if (fault === "attributed-base") frame.result.origins.chatgpt_base_url = {};
  }
  if (JSON.stringify(frame) !== before)
    appendFileSync(trace, JSON.stringify({ method: "fault-injected" }) + "\n");
}
const spawn = childProcess.spawn;
childProcess.spawn = (path, argv, options) => {
  assert.equal(path, launch.executableIdentity.realpath);
  const probe = argv.length === 1;
  assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
  const sandbox =
    '(version 1)(allow default)(deny network*)(deny file-read* (subpath "/Users/shuli/.codex"))';
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", sandbox, path, ...argv],
    options,
  );
  if (!probe) {
    const methods = new Map();
    if (fault) {
      let pending = "";
      const stdout = child.stdout.pipe(
        new Transform({
          transform(chunk, _encoding, done) {
            pending += chunk;
            let newline;
            while ((newline = pending.indexOf("\n")) >= 0) {
              const frame = JSON.parse(pending.slice(0, newline));
              pending = pending.slice(newline + 1);
              alter(frame, methods.get(frame.id));
              this.push(JSON.stringify(frame) + "\n");
            }
            done();
          },
        }),
      );
      child.stdout = stdout;
    }
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (data, ...args) => {
      const { id, method } = JSON.parse(data);
      if (id !== undefined) methods.set(id, method);
      if (method === "account/login/start") {
        appendFileSync(
          trace,
          JSON.stringify({ method: "withheld-login" }) + "\n",
        );
        throw Error("Fixture stopped at the login write");
      }
      assert.ok(
        [
          "initialize",
          "initialized",
          "config/read",
          "configRequirements/read",
        ].includes(method),
      );
      appendFileSync(trace, JSON.stringify({ method }) + "\n");
      return write(data, ...args);
    };
  }
  return child;
};
syncBuiltinESMExports();
