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
const issuerPort = query.get("issuerPort");
if (issuerPort) assert.match(issuerPort, /^[1-9][0-9]{0,4}$/);
const issuer = issuerPort ? "http://127.0.0.1:" + issuerPort : null;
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
    ["-p", sandbox + (issuer && !probe ? `(allow network-outbound (remote ip "localhost:${issuerPort}"))` : ""), path, ...argv],
    issuer && !probe ? {...options, env:{...options.env, CODEX_APP_SERVER_LOGIN_ISSUER:issuer}} : options,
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
              const method = methods.get(frame.id);
              if (issuer && method === "account/login/start") {
                const issued = frame.result?.type === "chatgptDeviceCode" &&
                  frame.result.verificationUrl === issuer + "/codex/device" &&
                  typeof frame.result.userCode === "string" && frame.result.userCode.length > 0;
                appendFileSync(trace, JSON.stringify({method:"native-login-reply", issued,
                  rpcError:frame.error?.code ?? null}) + "\n");
                if (fault === "issuer-corrupt" && issued) {
                  delete frame.result;
                  frame.error = { code: "invalid", message: "synthetic" };
                }
                if ((fault === "issuer-lost" && issued) ||
                    (fault === "issuer-lost-negative" && frame.error?.code === -32603)) {
                  child.kill("SIGTERM");
                  continue;
                }
              }
              alter(frame, method);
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
      if (!issuer && method === "account/login/start") {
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
          ...(issuer ? ["account/login/start"] : []),
        ].includes(method),
      );
      appendFileSync(trace, JSON.stringify({ method }) + "\n");
      return write(data, ...args);
    };
  }
  return child;
};
syncBuiltinESMExports();
