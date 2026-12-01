// Owned Claude Code stream-json session for the managed private-chat route.
// One fresh CLI process per enrollment; the session id is selected here and
// every event must echo it. Only the isolated loopback model fixture is
// accepted without a credential; the one reviewed live gateway additionally
// requires a project-bound credential (waiting_credentials otherwise).
import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { STATUS_TAG_RULE, MANAGED_STATUS_TAG_NOTE } from "./status-tag.mjs";

const execute = promisify(execFile);

export const claudeStreamContract = Object.freeze({
  provider: "claude",
  providerVersion: "2.1.81",
  capabilityVersion: "claude-2.1.81-stream-json-v1",
  tools: Object.freeze([
    "mcp__cingcing__conversation_read",
    "mcp__cingcing__message_get",
  ]),
});

const refusal = (code, outcome = "not_submitted") =>
  Object.assign(new Error(`Claude session: ${code}`), { code, outcome });
const fail = (code, outcome) => {
  throw refusal(code, outcome);
};
// A refusal before anything is created or launched: the executable, the
// build, the credential — all before the temporary HOME, the child and the
// registry. It is the executor's evidence that no writer or model was ever
// started for the launch (the registry must also have tracked no child).
// Nothing after the spawn carries it.
const neverStarted = (code) => {
  throw Object.assign(refusal(code), { neverStarted: true });
};
const string = (v, max) =>
  typeof v === "string" && !!v.trim() && !v.includes("\0") && v.isWellFormed() && Buffer.byteLength(v) <= max;
const only = (o, keys) =>
  o && Object.getPrototypeOf(o) === Object.prototype &&
  Reflect.ownKeys(o).every((k) => keys.includes(k));
const loopback = /^http:\/\/127\.0\.0\.1:\d+$/;

// The only live model boundary qualified for an owned session: one reviewed
// gateway, matched as the exact URL (any variant, userinfo, query or fragment
// is a different, unqualified endpoint), its reviewed models, and the env name
// the CLI reads the credential from. The value itself is never held here.
export const claudeLiveGateway = Object.freeze({
  endpoint: "https://open.bigmodel.cn/api/anthropic",
  models: Object.freeze(["glm-5.4"]),
  authEnv: "ANTHROPIC_AUTH_TOKEN",
});
const live = (endpoint) => endpoint === claudeLiveGateway.endpoint;
export const claudeQualifiedEndpoint = (endpoint) =>
  typeof endpoint === "string" && (loopback.test(endpoint) || live(endpoint));
// A credential key is bound to one verified project and one profile; the
// reference is all that config, receipts and diagnostics ever record.
const keyPart = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const claudeCredentialRef = (projectId, profileId) => {
  if (
    typeof projectId !== "string" ||
    typeof profileId !== "string" ||
    !keyPart.test(projectId) ||
    !keyPart.test(profileId)
  )
    return null;
  return `claude:${projectId}:${profileId}`;
};

export function assertClaudeStreamCapabilities(capabilities, ownership) {
  if (
    !only(capabilities, ["provider", "providerVersion", "capabilityVersion", "ownedThread", "tools", "images", "resume"]) ||
    !only(ownership, ["origin", "accessMode"]) ||
    ownership.origin !== "new-owned" ||
    ownership.accessMode !== "read-only"
  )
    fail("capability_unavailable");
  const c = claudeStreamContract;
  if (
    capabilities.provider !== c.provider ||
    capabilities.providerVersion !== c.providerVersion ||
    capabilities.capabilityVersion !== c.capabilityVersion ||
    capabilities.ownedThread !== true ||
    capabilities.tools !== true ||
    capabilities.images !== false ||
    capabilities.resume !== false
  )
    fail("capability_unavailable");
  return {
    provider: c.provider,
    capabilityVersion: c.capabilityVersion,
  };
}

/**
 * Open one owned session. `endpoint` is the isolated Anthropic Messages fixture
 * (ANTHROPIC_BASE_URL) or the reviewed live gateway; `contextMcp` is the local
 * Cingcing context service. A live gateway requires `credential`
 * ({ projectId, profileId, get(key) }): the fixed key is derived here from the
 * two verified ids, `get` is the trusted secrets reader, and the value reaches
 * the CLI child's environment alone. Nothing is read from user settings and
 * there is no fallback credential. `observe` receives non-secret structured
 * records (ids, sizes, usage, the credential reference) only.
 */
export async function openClaudeSession(options) {
  if (
    !only(options, [
      "executable", "cwd", "model", "contract", "contextMcp",
      "processRegistry", "endpoint", "turnTimeoutMs", "observe", "credential", "assertExecutable",
    ])
  )
    fail("invalid_options");
  const { executable, cwd, model, contract, contextMcp, processRegistry, endpoint, observe, credential, assertExecutable } = options;
  const credentialRef =
    credential === undefined
      ? null
      : only(credential, ["projectId", "profileId", "get"]) &&
        typeof credential.get === "function" &&
        claudeCredentialRef(credential.projectId, credential.profileId);
  if (
    !string(executable, 4096) || !isAbsolute(executable) ||
    !string(cwd, 4096) || !isAbsolute(cwd) ||
    !string(model, 200) || !string(contract, 8192) ||
    !only(contextMcp, ["endpoint", "token"]) ||
    !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(contextMcp.endpoint) ||
    !string(contextMcp.token, 4096) ||
    typeof endpoint !== "string" ||
    !claudeQualifiedEndpoint(endpoint) ||
    // The fixture runs without any credential; the live gateway only with a
    // reviewed model and a project-bound credential.
    (live(endpoint) && (!claudeLiveGateway.models.includes(model) || !credentialRef)) ||
    (!live(endpoint) && credential !== undefined) ||
    (options.turnTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.turnTimeoutMs) || options.turnTimeoutMs < 1000 || options.turnTimeoutMs > 900000)) ||
    (observe !== undefined && typeof observe !== "function") ||
    (assertExecutable !== undefined && typeof assertExecutable !== "function") ||
    (processRegistry !== undefined && (typeof processRegistry?.track !== "function" || typeof processRegistry.assertStopped !== "function"))
  )
    fail("invalid_options");
  const turnTimeoutMs = options.turnTimeoutMs ?? 120000;
  let binary;
  try {
    binary = await realpath(executable);
    if (!(await realpath(cwd))) throw Error();
  } catch {
    neverStarted("invalid_options");
  }
  const checkExecutable = () => {
    try {
      if (assertExecutable?.(binary) !== undefined) throw Error();
    } catch {
      neverStarted("capability_unavailable");
    }
  };
  checkExecutable();
  // The exact CLI build is the qualified protocol boundary.
  let version;
  try {
    ({ stdout: version } = await execute(binary, ["--version"], {
      cwd,
      env: { PATH: process.env.PATH },
      timeout: 20000,
    }));
  } catch {
    neverStarted("unsupported_version");
  }
  if (!version.trim().startsWith(claudeStreamContract.providerVersion + " "))
    neverStarted("unsupported_version");
  checkExecutable();
  // The credential is read once, here, after the build is qualified and before
  // anything is created or launched. Only a present, well-formed value is a
  // launch condition; a missing or unreadable one is visible and refuses.
  let secret = null;
  if (credentialRef) {
    let value = null;
    try {
      value = await credential.get(credentialRef);
    } catch {
      value = null;
    }
    if (!string(value, 4096)) neverStarted("waiting_credentials");
    secret = value;
  }

  const home = await mkdtemp(join(tmpdir(), "cingcing-claude-owned-"));
  try {
    checkExecutable();
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  }
  const sessionId = randomUUID();
  const report = (record) => {
    if (observe) {
      try { observe(Object.freeze({ sessionId, ...record })); } catch {}
    }
  };
  const child = spawn(
    binary,
    [
      "--bare",
      "-p",
      "--verbose",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--replay-user-messages",
      "--session-id", sessionId,
      "--no-session-persistence",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({
        mcpServers: {
          cingcing: {
            type: "http",
            url: contextMcp.endpoint,
            headers: { Authorization: "Bearer ${CINGCING_MCP_TOKEN}" },
          },
        },
      }),
      "--tools", "",
      "--allowedTools", claudeStreamContract.tools.join(","),
      "--permission-mode", "dontAsk",
      "--disable-slash-commands",
      "--setting-sources", "",
      "--model", model,
      "--system-prompt", contract + "\n\n" + STATUS_TAG_RULE + "\n" + MANAGED_STATUS_TAG_NOTE,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        ANTHROPIC_BASE_URL: endpoint,
        // The live credential reaches the child alone, under the reviewed env
        // name; the fixture keeps its fixed non-secret marker.
        ...(secret !== null ? { [claudeLiveGateway.authEnv]: secret } : { ANTHROPIC_API_KEY: "local-fixture-only" }),
        CINGCING_MCP_TOKEN: contextMcp.token,
        CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        NO_PROXY: "127.0.0.1,localhost",
      },
    },
  );
  // The value is handed to the child's environment and dropped here; the
  // adapter keeps only the non-sensitive reference.
  secret = null;
  const closed = once(child, "close");
  closed.catch(() => {});
  child.stderr.resume();
  child.stdin.on("error", () => child.kill("SIGKILL"));
  try {
    processRegistry?.track({ role: "app-server", child });
  } catch (error) {
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  report({ kind: "open", pid: child.pid ?? null, version: version.trim(), credentialRef });

  const listeners = new Set();
  let state = { status: "ready", threadId: sessionId },
    turn = null,
    retired = false,
    unconfirmed = false,
    closing;
  const publish = (next) => {
    state = Object.freeze({ threadId: sessionId, ...next });
    for (const listener of [...listeners]) {
      try { listener(structuredClone(state)); } catch {}
    }
  };
  const settleTurn = (status, fields, outcome) => {
    if (!turn || turn.settled) return;
    const current = turn;
    current.settled = true;
    turn = null;
    clearTimeout(current.timer);
    publish({ status, ...fields, ...(outcome ? { code: outcome } : {}) });
    report({
      kind: "turn",
      status,
      turnId: current.uuid,
      elapsedMs: Date.now() - current.started,
      ...(typeof fields.text === "string" ? { textBytes: Buffer.byteLength(fields.text) } : {}),
      ...(outcome ? { code: outcome } : {}),
    });
    // Only an unknown outcome rejects; a confirmed failure resolves with it.
    if (status === "outcome_unknown")
      current.reject(refusal(outcome, "outcome_unknown"));
    else
      current.resolve({
        status,
        turnId: current.uuid,
        ...(fields.receiptId ? { receiptId: fields.receiptId } : {}),
        ...(outcome ? { code: outcome } : {}),
      });
  };
  // Any untrusted stream fact retires the whole owned session; a later turn
  // must never reuse a process whose session identity or accounting is broken.
  const retire = (code) => {
    if (retired) return;
    retired = true;
    unconfirmed = true;
    child.kill("SIGKILL");
    if (turn && !turn.settled) settleTurn("outcome_unknown", { turnId: turn.uuid }, code);
    else publish({ status: "unavailable", code });
  };
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) break;
        let e;
        try { e = JSON.parse(value); } catch { continue; }
        if (!e || typeof e !== "object") continue;
        if (e.session_id !== undefined && e.session_id !== sessionId) {
          retire("session_mismatch");
          break;
        }
        report({
          kind: "event",
          type: e.type,
          subtype: e.subtype,
          uuid: e.uuid,
          replay: e.isReplay === true,
          ...(e.type === "assistant" && e.message ? { model: e.message.model ?? null, usage: e.message.usage ?? null } : {}),
          ...(e.type === "result" ? { usage: e.usage ?? null, modelUsage: e.modelUsage ?? null, costUsd: e.total_cost_usd ?? null, turns: e.num_turns ?? null } : {}),
        });
        if (retired) continue;
        if (e.type === "user" && e.isReplay === true && turn && !turn.settled && e.uuid === turn.uuid) {
          if (turn.accepted) { retire("duplicate_ack"); continue; }
          turn.accepted = true;
          publish({ status: "accepted", turnId: turn.uuid });
          continue;
        }
        if (e.type === "result" && turn && !turn.settled) {
          if (
            !turn.accepted || e.is_error !== false || e.subtype !== "success" ||
            typeof e.result !== "string" || !e.result.trim() || typeof e.uuid !== "string" || !e.uuid
          ) {
            // A result without acceptance, or an error result, is never a receipt.
            if (turn.accepted) settleTurn("failed", { turnId: turn.uuid }, "provider_result_" + (e.subtype ?? "unknown"));
            else retire("unconfirmed_result");
            continue;
          }
          settleTurn("completed", { turnId: turn.uuid, receiptId: e.uuid, text: e.result });
        }
      }
    } catch {
      // Reader failure is a disconnect; the stream end handles the turn.
    }
    if (!retired) retire("disconnected");
  })();

  return Object.freeze({
    capabilities: Object.freeze({
      provider: claudeStreamContract.provider,
      providerVersion: claudeStreamContract.providerVersion,
      capabilityVersion: claudeStreamContract.capabilityVersion,
      ownedThread: true,
      tools: true,
      images: false,
      resume: false,
    }),
    readTurn: () => structuredClone(state),
    subscribe(fn) {
      if (typeof fn !== "function") fail("invalid_listener");
      if (retired || closing) fail("session_unavailable");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    submit(items) {
      // Pre-flight refusals reject like the Codex adapter; the executor awaits
      // submit() after durable permission, so a throw would be misaccounted.
      if (retired || closing || unconfirmed || turn) return Promise.reject(refusal("session_unavailable"));
      if (!Array.isArray(items) || !items.length || items.some((i) => !only(i, ["type", "text"]) || i.type !== "text" || !string(i.text, 128 * 1024)))
        return Promise.reject(refusal("invalid_options"));
      const uuid = randomUUID();
      const content = items.length === 1 ? items[0].text : items.map((i) => ({ type: "text", text: i.text }));
      const frame = JSON.stringify({
        type: "user",
        uuid,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content },
      });
      const result = new Promise((resolve, reject) => {
        turn = { uuid, accepted: false, settled: false, started: Date.now(), resolve, reject };
      });
      turn.timer = setTimeout(() => retire("turn_timeout"), turnTimeoutMs);
      turn.timer.unref?.();
      publish({ status: "submitting" });
      report({ kind: "frame", uuid, bytes: Buffer.byteLength(frame) + 1 });
      try {
        child.stdin.write(frame + "\n");
      } catch {
        retire("provider_unavailable");
      }
      return result;
    },
    close() {
      if (closing) return closing;
      closing = (async () => {
        retired = true;
        if (turn && !turn.settled) settleTurn("interrupted", { turnId: turn.uuid }, "provider_unavailable");
        child.kill("SIGKILL");
        await closed;
        await rm(home, { recursive: true, force: true }).catch(() => {});
      })();
      return closing;
    },
  });
}
