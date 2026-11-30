// Not registered with any live executor. Only newly created, privately owned threads.
import {
  mkdir,
  mkdtemp,
  chmod,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  CodexStdio,
  protocolError,
  probeCodexVersion,
} from "./codex-stdio.mjs";
import { contextMcpGuard } from "./codex-context-mcp.mjs";
import { claimCodexInteractiveAuth } from "./codex-interactive-auth.mjs";
import { assertCodexWireContract } from "./codex-wire-contract.mjs";
import { takeInboundVisionInput } from "./inbound-image-service.mjs";
import {
  MAX_MCP_ITEM_BYTES,
  MAX_MCP_TURN_BYTES,
  MAX_OTHER_TURN_BYTES,
  MAX_TURN_ENVELOPE_BYTES,
  MAX_TURN_WIRE_BYTES,
  MAX_OBSERVED_ITEMS,
  serializedBytes,
  isCapacityError,
} from "./codex-limits.mjs";
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const string = (v, max = 4096) =>
  typeof v === "string" &&
  !!v.trim() &&
  !v.includes("\0") &&
  v.isWellFormed() &&
  Buffer.byteLength(v) <= max;
const only = (o, keys) =>
  object(o) && Object.keys(o).every((k) => keys.includes(k));
const tokenCounts170 = [
  "totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens",
  "outputTokens", "reasoningOutputTokens",
];
function validUsage170(usage) {
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  return (
    only(usage, ["total", "last", "modelContextWindow"]) &&
    (usage.modelContextWindow === null || count(usage.modelContextWindow)) &&
    [usage.total, usage.last].every((part) =>
      only(part, tokenCounts170) && tokenCounts170.every((key) => count(part[key])))
  );
}
const completed170Fields = [
  "threadId",
  "turnId",
  "item",
  "completedAtMs",
  "contentTokenCount",
];
const visionWire = Object.freeze({
  providerVersion: "0.172.0",
  modelId: "gpt-6.1-sol",
  providerId: "cingcing_openai_vision",
  nativeBytes: 304630320,
  nativeSha256:
    "f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6",
});
const visionSessions = new WeakMap();
const visionConfig = [
  'cli_auth_credentials_store = "ephemeral"',
  `model_provider = "${visionWire.providerId}"`,
  'web_search = "disabled"',
  `[model_providers.${visionWire.providerId}]`,
  'name = "OpenAI vision"',
  'base_url = "https://api.openai.com/v1"',
  'env_key = "OPENAI_API_KEY"',
  'wire_api = "responses"',
  "supports_websockets = false",
  "request_max_retries = 0",
  "stream_max_retries = 0",
  "[agents]",
  "enabled = false",
  "[features]",
  ...[
    "hooks",
    "plugins",
    "apps",
    "shell_tool",
    "unified_exec",
    "multi_agent_v2",
    "view_image",
    "image_generation",
  ].map((key) => `${key} = false`),
  "",
].join("\n");
function bound(n, fallback) {
  if (n === undefined) return fallback;
  if (!Number.isInteger(n) || n < 10 || n > 300000)
    throw protocolError("invalid_options", "not_submitted");
  return n;
}
export function buildCodexInput(items) {
  if (!Array.isArray(items) || !items.length || items.length > 16)
    throw protocolError("invalid_input", "not_submitted");
  const result = items.map((item) => {
    if (
      only(item, ["type", "text"]) &&
      item.type === "text" &&
      string(item.text, 128 * 1024)
    )
      return { type: "text", text: item.text, text_elements: [] };
    if (
      only(item, ["type", "path"]) &&
      item.type === "localImage" &&
      string(item.path) &&
      isAbsolute(item.path)
    )
      return { type: "localImage", path: item.path };
    throw protocolError("invalid_input", "not_submitted");
  });
  if (Buffer.byteLength(JSON.stringify(result)) > 192 * 1024)
    throw protocolError("input_budget", "not_submitted");
  return result;
}
function validTurn(turn) {
  return (
    object(turn) &&
    string(turn.id) &&
    ["inProgress", "completed", "failed", "interrupted"].includes(
      turn.status,
    ) &&
    Array.isArray(turn.items) &&
    ["full", "summary", "notLoaded"].includes(turn.itemsView) &&
    (turn.error === null || object(turn.error))
  );
}
export async function openCodexSession(options) {
  return openCodexWireSession(options);
}
// Dedicated, explicitly opened host session. Never select it via the existing
// owner pilot profile, whose measured restricted v5 rejects image input.
export async function openCodexVisionSession({
  executable,
  apiKey,
  requestTimeoutMs,
  turnTimeoutMs,
  processRegistry,
} = {}) {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !string(executable) ||
    !isAbsolute(executable) ||
    !string(apiKey, 512) ||
    /[^\x21-\x7e]/.test(apiKey)
  )
    throw protocolError("capability_unavailable", "not_submitted");
  try {
    executable = await realpath(executable);
    let size = 0;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(executable)) {
      size += chunk.length;
      if (size > visionWire.nativeBytes) throw Error();
      hash.update(chunk);
    }
    if (
      size !== visionWire.nativeBytes ||
      hash.digest("hex") !== visionWire.nativeSha256
    )
      throw Error();
  } catch {
    throw protocolError("unsupported_version", "not_submitted");
  }
  return openCodexWireSession(
    {
      executable,
      model: visionWire.modelId,
      contract:
        "Respond to the current Feishu message and its attached images.",
      requestTimeoutMs,
      turnTimeoutMs,
      processRegistry,
    },
    undefined,
    { apiKey },
  );
}

// Bind one real session to the exact route and caller proof for its lifetime.
export function bindCodexVisionSession(session, { routingProof, callerProof }) {
  const owned = visionSessions.get(session);
  if (!owned || !routingProof || !callerProof)
    throw protocolError("capability_unavailable", "not_submitted");
  visionSessions.delete(session);
  const binding = Object.freeze({ routingProof, callerProof });
  return Object.freeze({
    assertBinding(route, source) {
      if (
        route.sessionId !== owned.threadId ||
        source.routingProof !== routingProof ||
        source.callerProof !== callerProof
      )
        throw protocolError("capability_unavailable", "not_submitted");
    },
    assertCanPrepare: owned.assertCanPrepare,
    submit: (proof) => owned.submit(proof, binding),
  });
}
// 0.170 uses only a private auth claim or the unmounted protocol test seam.
async function openCodexWireSession(options, selection, vision) {
  let wire = vision ? visionWire : assertCodexWireContract(selection);
  if (
    !only(options, [
      "executable",
      "cwd",
      "model",
      "contract",
      "requestTimeoutMs",
      "turnTimeoutMs",
      "contextMcp",
      "processRegistry",
      "interactiveAuth",
    ])
  )
    throw protocolError("capability_unavailable", "not_submitted");
  if (
    options.processRegistry !== undefined &&
    (!options.processRegistry ||
      typeof options.processRegistry.track !== "function")
  )
    throw protocolError("invalid_options", "not_submitted");
  const { executable, model, contract } = options;
  if (
    selection !== undefined &&
    (model !== wire.modelId || options.interactiveAuth !== undefined)
  )
    throw protocolError("capability_unavailable", "not_submitted");
  const interactive =
    options.interactiveAuth === undefined
      ? null
      : claimCodexInteractiveAuth(options.interactiveAuth, {
          executable,
          cwd: options.cwd,
          model,
          contract,
          processRegistry: options.processRegistry,
        });
  const ephemeral170 = interactive?.ephemeral170 === true;
  if (
    !string(executable) ||
    !isAbsolute(executable) ||
    (!vision && (!string(options.cwd) || !isAbsolute(options.cwd))) ||
    !string(model, 200) ||
    !string(contract, 8192)
  )
    throw protocolError("invalid_options", "not_submitted");
  const requestTimeoutMs = bound(options.requestTimeoutMs, 10000),
    turnTimeoutMs = bound(options.turnTimeoutMs, 300000);
  // Validate the trusted descriptor before launching anything or writing state.
  let contextDescriptor;
  if (options.contextMcp !== undefined) {
    contextMcpGuard(options.contextMcp, options.cwd);
    contextDescriptor = { ...options.contextMcp };
  }
  if (ephemeral170 && !contextDescriptor)
    throw protocolError("context_mcp_unavailable", "not_submitted");
  let cwd, home;
  try {
    if (!ephemeral170 && !vision) cwd = await realpath(options.cwd);
    home = await realpath(
      await mkdtemp(join(tmpdir(), "cingcing-codex-owned-")),
    );
    await chmod(home, 0o700);
    if (ephemeral170 || vision) {
      cwd = join(home, "cwd");
      for (const name of ["cwd", "sqlite", "logs", "tmp"])
        await mkdir(join(home, name), { mode: 0o700 });
    }
  } catch {
    if (home) {
      const cleanup = rm(home, { recursive: true, force: true });
      if (interactive) await cleanup;
      else await cleanup.catch(() => {});
    }
    interactive?.cleaned();
    throw protocolError("private_workspace_unavailable", "not_submitted");
  }
  const env = {
    PATH: interactive
      ? "/opt/homebrew/bin:/usr/bin:/bin"
      : (process.env.PATH ?? ""),
    LANG: "C.UTF-8",
    CODEX_HOME: home,
    ...(interactive || vision ? { HOME: home } : {}),
    ...(vision ? { OPENAI_API_KEY: vision.apiKey } : {}),
    ...(ephemeral170 || vision
      ? {
          TMPDIR: join(home, "tmp"),
          CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1",
        }
      : {}),
  };
  if (!interactive && process.env.SystemRoot)
    env.SystemRoot = process.env.SystemRoot;
  const context =
    contextDescriptor === undefined
      ? null
      : contextMcpGuard(contextDescriptor, cwd, interactive?.restricted);
  let contextReady = false,
    contextThread,
    startupEvents = 0;
  let transport, closing, threadId, active, threadNotice, stopOwnedProbe;
  let admissions = 0;
  let codeModeWarningSeen = false;
  // Images from a completed turn remain in the native thread's history.
  // A single vision turn prevents a later request from resending that history.
  const turnLimit = vision ? 1 : ephemeral170 ? 2 : 1024;
  const usedTurns = () => (ephemeral170 || vision ? admissions : turnIds.size);
  let state = { status: "opening" },
    failure;
  const listeners = new Set(),
    turnIds = new Set(),
    early = [],
    earlyThread = [];
  const publish = (next) => {
    state = next;
    for (const fn of listeners) {
      try {
        const result = fn(structuredClone(state));
        if (result != null && typeof result.then === "function") {
          // Synchronous callbacks only. Consume rejection without allowing an
          // async DB write to masquerade as persisted acceptance/completion.
          void Promise.resolve(result).catch(() => {});
          throw protocolError("controller_callback_failed");
        }
      } catch {
        listeners.clear(); // Fence recursion and remaining/late subscribers.
        const error = protocolError("controller_callback_failed");
        if (failure) {
          // A listener can fail while reporting a preexisting transport fault.
          // Preserve the callback failure without reentering fail()/publish().
          failure = error;
          state = { ...state, status: "outcome_unknown", code: error.code };
        } else fail(error);
        transport?.fail(error.code);
        return false;
      }
    }
    return true;
  };
  const settle = (status, code, text = "") => {
    if (!active) return;
    const finishing = active;
    clearTimeout(active.timer);
    active.cleanup?.();
    if (status === "completed" && active.assertImageCurrent) {
      try {
        active.assertImageCurrent();
      } catch {
        status = "outcome_unknown";
        code = "vision_context_changed";
      }
    }
    if (active !== finishing) return;
    const resolve = active.resolve;
    const next = {
      status,
      threadId,
      ...(active.id ? { turnId: active.id } : {}),
      ...(code ? { code } : {}),
      ...(status === "completed" ? { text } : {}),
      ...(active.calls.size
        ? {
            toolCalls: [...active.calls.values()].map((call) => ({
              itemId: call.itemId,
              tool: call.tool,
              status:
                call.status === "inProgress" ? "outcome_unknown" : call.status,
            })),
          }
        : {}),
    };
    active = null;
    const delivered = publish(next);
    const result = delivered
      ? next
      : {
          status: "outcome_unknown",
          threadId,
          ...(next.turnId ? { turnId: next.turnId } : {}),
          code: "controller_callback_failed",
        };
    resolve(structuredClone(result));
  };
  const fail = (error) => {
    if (failure) return;
    failure = error;
    early.length = 0;
    earlyThread.length = 0;
    if (active) settle("outcome_unknown", error.code);
    else publish({ status: "unavailable", code: error.code });
    // Escalate termination even if a controller forgets to close after a fault.
    // Defer to avoid reentering the transport's close initialization.
    void Promise.resolve()
      .then(close)
      .catch(() => {});
  };
  const checkItem = (item) => {
    if (typeof item?.id === "string" && Buffer.byteLength(item.id) > 4096)
      throw protocolError("item_capacity_exceeded");
    if (
      !object(item) ||
      !string(item.id) ||
      ![
        "userMessage",
        "agentMessage",
        "reasoning",
        "plan",
        ...(contextReady ? ["mcpToolCall"] : []),
      ].includes(item.type)
    )
      throw protocolError("unsupported_item");
    if (item.type === "mcpToolCall") context.call(item);
    if (
      item.type === "agentMessage" &&
      (typeof item.text !== "string" ||
        ![null, "commentary", "final_answer"].includes(item.phase))
    )
      throw protocolError("invalid_item");
  };
  const itemBudget = (type, previous, size) => {
    const category = type === "mcpToolCall" ? "mcpBytes" : "otherBytes";
    const nextSize = Math.max(previous?.bytes ?? 0, size);
    if (type === "mcpToolCall" && nextSize > MAX_MCP_ITEM_BYTES)
      throw protocolError("mcp_item_capacity_exceeded");
    const nextTotal = active[category] + nextSize - (previous?.bytes ?? 0);
    if (
      nextTotal >
      (type === "mcpToolCall" ? MAX_MCP_TURN_BYTES : MAX_OTHER_TURN_BYTES)
    )
      throw protocolError(
        type === "mcpToolCall"
          ? "mcp_turn_capacity_exceeded"
          : "non_mcp_turn_capacity_exceeded",
      );
    active[category] = nextTotal;
    return nextSize;
  };
  // Retain identity/lifecycle for every observed item, independently of final
  // text and MCP outcome storage. No plan/user/reasoning/commentary body stays here.
  const observeItem = (item, stage) => {
    const previous = active.observed.get(item.id);
    if (
      previous &&
      (previous.type !== item.type ||
        (previous.type === "agentMessage" &&
          (previous.phase !== null || previous.lifecycle === "completed") &&
          previous.phase !== item.phase))
    )
      throw protocolError("conflicting_item_identity");
    if (!previous && active.observed.size >= MAX_OBSERVED_ITEMS)
      throw protocolError("item_capacity_exceeded");
    if (stage === "started" && previous && previous.lifecycle !== "snapshot")
      throw protocolError("invalid_item_start");
    if (stage === "completed" && previous?.lifecycle === "completed")
      throw protocolError("invalid_item_completion");
    if (
      stage === "terminal" &&
      item.type === "mcpToolCall" &&
      previous?.lifecycle !== "completed"
    )
      throw protocolError("incomplete_tool");
    let call;
    if (item.type === "mcpToolCall") {
      call = context.call(item);
      const confirmed = active.calls.get(item.id);
      if (
        confirmed &&
        (confirmed.identity !== call.identity ||
          (confirmed.status !== "inProgress" &&
            confirmed.outcome !== call.outcome))
      )
        throw protocolError("conflicting_tool");
      if (stage === "started" && call.status !== "inProgress")
        throw protocolError("invalid_tool_start");
      if (
        stage === "completed" &&
        (!confirmed ||
          confirmed.status !== "inProgress" ||
          call.status === "inProgress")
      )
        throw protocolError("invalid_tool_completion");
      // Every snapshot and event binds only hashes and public lifecycle metadata.
      // A terminal snapshot cannot be downgraded or have its outcome replaced.
      active.calls.set(item.id, call);
    }
    const bytes = itemBudget(item.type, previous, serializedBytes(item));
    const baseBytes =
      previous?.baseBytes ??
      serializedBytes(
        item.type === "agentMessage" ? { ...item, text: "" } : item,
      );
    active.observed.set(item.id, {
      type: item.type,
      phase: item.type === "agentMessage" ? item.phase : null,
      bytes,
      baseBytes,
      deltaBytes: previous?.deltaBytes ?? 0,
      lifecycle:
        stage === "snapshot"
          ? call && call.status !== "inProgress"
            ? "completed"
            : (previous?.lifecycle ?? "snapshot")
          : stage === "terminal"
            ? "completed"
            : stage,
    });
  };
  const observeDelta = (id, type, text) => {
    const previous = active.observed.get(id);
    if (
      !previous ||
      previous.type !== type ||
      !["started", "streaming"].includes(previous.lifecycle)
    )
      throw protocolError("invalid_item_delta");
    const deltaBytes = previous.deltaBytes + serializedBytes(text);
    const bytes = itemBudget(type, previous, previous.baseBytes + deltaBytes);
    previous.bytes = bytes;
    previous.deltaBytes = deltaBytes;
    previous.lifecycle = "streaming";
  };
  const checkEnvelope = (method, params) => {
    const envelope = { ...params };
    // Exclude only the payload this method actually validates and charges.
    // Same-named unrelated fields must remain part of the envelope budget.
    const turnPayload =
      method === "turn/started" || method === "turn/completed";
    if (turnPayload && object(params?.turn))
      envelope.turn = { ...params.turn, items: [] };
    if (method === "item/started" || method === "item/completed")
      envelope.item = null;
    if (method === "item/agentMessage/delta") envelope.delta = "";
    if (method === "item/mcpToolCall/progress") envelope.message = "";
    const separators =
      turnPayload && Array.isArray(params?.turn?.items)
        ? Math.max(0, params.turn.items.length - 1)
        : 0;
    if (
      serializedBytes({ method, params: envelope }) + separators >
      MAX_TURN_ENVELOPE_BYTES
    )
      throw protocolError("turn_envelope_capacity_exceeded");
  };
  const checkTerminalItems = (turn) => {
    const terminalItems = new Map();
    for (const item of turn.items) {
      checkItem(item);
      if (terminalItems.has(item.id)) throw protocolError("conflicting_final");
      terminalItems.set(item.id, item);
      observeItem(item, turn.itemsView === "full" ? "terminal" : "snapshot");
      if (item.type === "mcpToolCall") {
        const confirmed = active.calls.get(item.id),
          actual = context.call(item);
        if (
          !confirmed ||
          confirmed.identity !== actual.identity ||
          confirmed.outcome !== actual.outcome
        )
          throw protocolError("conflicting_tool");
      }
    }
    for (const [id, observed] of active.observed) {
      if (
        (turn.itemsView === "full" && !terminalItems.has(id)) ||
        (turn.status === "completed" && observed.lifecycle !== "completed")
      )
        throw protocolError("incomplete_item");
    }
    for (const call of active.calls.values()) {
      if (
        call.status === "inProgress" ||
        (turn.itemsView === "full" &&
          terminalItems.get(call.itemId)?.type !== "mcpToolCall")
      )
        throw protocolError("incomplete_tool");
    }
    if (turn.itemsView === "full") {
      for (const confirmed of active.items.values()) {
        const item = terminalItems.get(confirmed.id);
        if (
          !item ||
          item.type !== confirmed.type ||
          item.phase !== confirmed.phase ||
          item.text !== confirmed.text
        )
          throw protocolError("conflicting_final");
      }
    }
  };
  const finalText = (turn) => {
    const items =
      turn.itemsView === "full" ? turn.items : [...active.items.values()];
    if (turn.itemsView !== "full" && !items.length)
      throw protocolError("incomplete_turn");
    const texts = [];
    for (const item of items) {
      checkItem(item);
      if (item.type === "agentMessage" && item.phase === "final_answer") {
        if (typeof item.text !== "string" || !item.text.isWellFormed())
          throw protocolError("invalid_item");
        if (Buffer.byteLength(item.text) > 128 * 1024)
          throw protocolError("final_capacity_exceeded");
        texts.push(item.text);
      }
    }
    const text = texts.join("\n");
    if (Buffer.byteLength(text) > 128 * 1024)
      throw protocolError("final_capacity_exceeded");
    return text;
  };
  const notification = ({ method, params }) => {
    interactive?.guard();
    if (active) checkEnvelope(method, params);
    if (vision && method === "account/rateLimits/updated") {
      if (
        !only(params, ["rateLimits"]) ||
        !object(params.rateLimits) ||
        serializedBytes(params) > MAX_TURN_ENVELOPE_BYTES
      )
        throw protocolError("invalid_event");
      return;
    }
    if (
      (interactive?.restricted || vision) &&
      method === "remoteControl/status/changed"
    ) {
      if (
        ++startupEvents > 32 ||
        !only(params, [
          "status",
          "serverName",
          "installationId",
          "environmentId",
        ]) ||
        Object.keys(params).length !== 4 ||
        params.status !== "disabled" ||
        !string(params.serverName, 512) ||
        !string(params.installationId, 512) ||
        params.environmentId !== null
      )
        throw protocolError("unsupported_event");
      return;
    }
    if (method === "mcpServer/startupStatus/updated") {
      if (!context || ++startupEvents > 32)
        throw protocolError("unsupported_event");
      const id = context.startup(params, threadId);
      if (id && contextThread && id !== contextThread)
        throw protocolError("foreign_thread");
      if (id) contextThread = id;
      return;
    }
    if (method === "thread/started") {
      if (
        !object(params?.thread) ||
        !string(params.thread.id) ||
        (threadId && params.thread.id !== threadId) ||
        (threadNotice && threadNotice !== params.thread.id)
      )
        throw protocolError("foreign_thread");
      threadNotice = params.thread.id;
      return;
    }
    if (!threadId && method === "thread/status/changed") {
      if (earlyThread.length >= 8) throw protocolError("event_budget");
      earlyThread.push({ method, params });
      return;
    }
    if (!threadId || !object(params) || params.threadId !== threadId)
      throw protocolError("foreign_thread");
    if (interactive?.restricted && method === "warning") {
      // The pinned standalone emits this once when its optional sibling is absent.
      const missingHost = join(dirname(executable), "codex-code-mode-host");
      const expected = "Code Mode is unavailable because failed to spawn code-mode host " +
        missingHost + ": host executable was not found. Code mode will fail closed; " +
        "enable `features.code_mode_host` and install `codex-code-mode-host`.";
      if (
        !active ||
        codeModeWarningSeen ||
        !only(params, ["threadId", "message"]) ||
        params.message !== expected
      )
        throw protocolError("unsupported_event");
      codeModeWarningSeen = true;
      return;
    }
    if (method === "thread/status/changed") {
      if (
        !object(params.status) ||
        !["idle", "active", "notLoaded", "systemError"].includes(
          params.status.type,
        )
      )
        throw protocolError("invalid_status");
      if (params.status.type === "systemError")
        throw protocolError("provider_unavailable");
      return;
    }
    if (
      !((interactive?.restricted || vision) && method === "thread/tokenUsage/updated") &&
      ![
        "turn/started",
        "turn/completed",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
        "item/mcpToolCall/progress",
        "error",
      ].includes(method)
    )
      throw protocolError("unsupported_event");
    if (!active) throw protocolError("unexpected_turn_event");
    if (!active.id) {
      if (early.length >= 32) throw protocolError("event_budget");
      early.push({ method, params });
      return;
    }
    const id = method.startsWith("turn/") ? params.turn?.id : params.turnId;
    if (id !== active.id) throw protocolError("foreign_turn");
    if (method === "thread/tokenUsage/updated") {
      if (
        !only(params, ["threadId", "turnId", "tokenUsage"]) ||
        !object(params.tokenUsage) ||
        (interactive?.restricted && !validUsage170(params.tokenUsage))
      )
        throw protocolError("invalid_event");
      return;
    }
    if (method === "turn/started") {
      if (
        !validTurn(params.turn) ||
        params.turn.status !== "inProgress" ||
        active.started
      )
        throw protocolError("invalid_turn_start");
      active.started = true;
      for (const item of params.turn.items) {
        checkItem(item);
        observeItem(item, "snapshot");
      }
      publish({ status: "running", threadId, turnId: active.id });
    } else if (method === "turn/completed") {
      const turn = params.turn;
      if (
        !active.started ||
        !validTurn(turn) ||
        turn.status === "inProgress" ||
        (turn.status === "completed" && turn.error !== null)
      )
        throw protocolError("invalid_completion");
      checkTerminalItems(turn);
      const text = turn.status === "completed" ? finalText(turn) : "";
      settle(turn.status, undefined, text);
    } else if (method === "error") {
      if (typeof params.willRetry !== "boolean" || !object(params.error))
        throw protocolError("invalid_error_event");
      // The supported terminal turn event, never error prose, settles work.
    } else if (method === "item/agentMessage/delta") {
      if (!string(params.itemId) || typeof params.delta !== "string")
        throw protocolError("invalid_item");
      observeDelta(params.itemId, "agentMessage", params.delta);
    } else if (method === "item/mcpToolCall/progress") {
      if (
        !string(params.itemId) ||
        typeof params.message !== "string" ||
        active.calls.get(params.itemId)?.status !== "inProgress"
      )
        throw protocolError("invalid_tool_progress");
      observeDelta(params.itemId, "mcpToolCall", params.message);
    } else {
      const completed170 =
        (wire.providerVersion === "0.170.0" || vision) &&
        method === "item/completed";
      if (
        completed170 &&
        (!only(params, completed170Fields) ||
          !Number.isSafeInteger(params.completedAtMs))
      )
        throw protocolError("invalid_item");
      if (
        Object.hasOwn(params, "contentTokenCount") &&
        (!completed170 ||
          (params.contentTokenCount !== null &&
            (!Number.isSafeInteger(params.contentTokenCount) ||
              params.contentTokenCount < 0)))
      )
        throw protocolError("invalid_item");
      checkItem(params.item);
      const item = params.item;
      observeItem(item, method === "item/started" ? "started" : "completed");
      if (
        method === "item/completed" &&
        item.type === "agentMessage" &&
        item.phase === "final_answer"
      ) {
        if (!item.text.isWellFormed() || active.items.has(item.id))
          throw protocolError("invalid_item");
        active.finalBytes += Buffer.byteLength(item.text);
        if (active.finalBytes > 128 * 1024 || active.items.size >= 128)
          throw protocolError("final_capacity_exceeded");
        active.items.set(item.id, {
          type: item.type,
          id: item.id,
          phase: item.phase,
          text: item.text,
        });
      }
    }
  };
  const close = () => {
    if (closing) return closing;
    let resolve, reject;
    closing = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    void closing.catch(() => {});
    interactive?.close();
    void (async () => {
      if (stopOwnedProbe) await stopOwnedProbe();
      if (transport) await transport.close();
      try {
        await rm(home, { recursive: true, force: true });
      } catch {
        throw protocolError("private_cleanup_failed");
      }
      interactive?.cleaned();
    })().then(resolve, reject);
    return closing;
  };
  interactive?.bindClose(close);
  try {
    if (interactive) {
      interactive.guard();
      const verified = await interactive.verifyExecutable();
      if (ephemeral170) {
        wire = assertCodexWireContract(verified);
        if (wire.providerVersion !== "0.170.0")
          throw protocolError("unsupported_version", "not_submitted");
      }
      interactive.guard();
    }
    const version = await probeCodexVersion({
      executable,
      cwd,
      env,
      timeoutMs: requestTimeoutMs,
      processRegistry: options.processRegistry,
      ...(interactive
        ? {
            beforeSpawn: interactive.guard,
            onOwnedProbe(stop) {
              stopOwnedProbe = stop;
            },
          }
        : {}),
    });
    interactive?.guard();
    if (interactive?.assertVersion) interactive.assertVersion(version);
    else if (version.trim() !== `codex-cli ${wire.providerVersion}`)
      throw protocolError("unsupported_version", "not_submitted");
    if (context || interactive || vision) {
      const storage =
        ephemeral170 || vision
          ? `sqlite_home = ${JSON.stringify(join(home, "sqlite"))}\nlog_dir = ${JSON.stringify(join(home, "logs"))}\n`
          : "";
      await writeFile(
        join(home, "config.toml"),
        (interactive?.config ?? "") +
          storage +
          (vision ? visionConfig : "") +
          (context?.config ?? ""),
        {
          flag: "wx",
          mode: 0o600,
        },
      );
      interactive?.guard();
      if (context) Object.assign(env, context.env);
    }
    if (ephemeral170) {
      if (
        assertCodexWireContract(await interactive.verifyExecutable()) !== wire
      )
        throw protocolError("unsupported_version", "not_submitted");
      interactive.guard();
    }
    transport = new CodexStdio({
      executable,
      cwd,
      env,
      timeoutMs: requestTimeoutMs,
      processRegistry: options.processRegistry,
      interactiveAuth: options.interactiveAuth,
      timestampedNotifications: Boolean(vision),
      onNotification: notification,
      onFailure: fail,
      onBytes: (bytes) => {
        if (active) {
          active.wireBytes += bytes;
          if (active.wireBytes > MAX_TURN_WIRE_BYTES)
            throw protocolError("turn_wire_capacity_exceeded");
        }
      },
    });
    interactive?.guard();
    const initialized = await transport.request("initialize", {
      clientInfo: {
        name: "cingcing-owned",
        title: "Cingcing managed session",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: ephemeral170 || Boolean(vision),
        requestAttestation: false,
      },
    });
    interactive?.guard();
    if (
      !object(initialized) ||
      !string(initialized.userAgent) ||
      initialized.codexHome !== home ||
      !string(initialized.platformFamily) ||
      !string(initialized.platformOs)
    )
      throw protocolError("invalid_initialize");
    transport.notify("initialized");
    if (interactive) {
      await interactive.authenticate(transport, cwd, context, home);
      interactive.guard();
      if (context) {
        interactive.markOpenStage("auth_prethread_inventory_rpc");
        const inventory = await transport.request("mcpServerStatus/list", { detail: "full", limit: 10 });
        interactive.markOpenStage("auth_prethread_inventory_invalid");
        context.checkInventory(inventory, "before-thread");
        interactive.guard();
      }
    }
    if (context) {
      interactive?.markOpenStage("auth_verified_context_config");
      context.checkConfig(await transport.request("config/read", { cwd, includeLayers: false }));
    }
    interactive?.guard();
    interactive?.markOpenStage("auth_thread_start_rpc");
    const response = await transport.request("thread/start", {
      cwd,
      model,
      developerInstructions: contract,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    });
    interactive?.guard();
    interactive?.markOpenStage("auth_thread_start_contract");
    const thread = response?.thread;
    if (
      failure ||
      !object(thread) ||
      !string(thread.id) ||
      thread.cwd !== cwd ||
      response.cwd !== cwd ||
      response.model !== model ||
      ((interactive || vision || selection !== undefined) &&
        response.modelProvider !==
          (vision ? visionWire.providerId : "openai")) ||
      ((wire.providerVersion === "0.170.0" || vision) &&
        thread.modelProvider !== (vision ? visionWire.providerId : "openai")) ||
      thread.model !== model ||
      thread.cliVersion !== wire.providerVersion ||
      thread.forkedFromId !== null ||
      thread.parentThreadId !== null ||
      thread.ephemeral !== true ||
      !Array.isArray(thread.turns) ||
      thread.turns.length ||
      (threadNotice && threadNotice !== thread.id) ||
      response.approvalPolicy !== "never" ||
      response.sandbox?.type !== "readOnly" ||
      response.sandbox.networkAccess !== false
    )
      throw protocolError("invalid_owned_thread");
    interactive?.assertNewThread(thread.id);
    threadId = thread.id;
    if (contextThread && contextThread !== threadId)
      throw protocolError("foreign_thread");
    if (context) {
      interactive?.markOpenStage("auth_thread_inventory_rpc");
      const inventory = await transport.request("mcpServerStatus/list", { threadId, detail: "full", limit: 10 });
      interactive?.markOpenStage("auth_thread_inventory_invalid");
      context.checkInventory(inventory);
      if (failure || closing)
        throw failure ?? protocolError("session_unavailable");
      contextReady = true;
    }
    interactive?.markOpenStage("auth_thread_ready");
    for (const event of earlyThread) notification(event);
    if (failure || closing)
      throw failure ?? protocolError("session_unavailable");
    publish({ status: "ready", threadId });
  } catch (error) {
    // A probe with unconfirmed exit may still own this directory. Do not erase
    // its state or downgrade uncertainty to an ordinary cleaned-up rejection.
    if (error.code === "close_unconfirmed")
      throw protocolError("close_unconfirmed");
    await close();
    throw protocolError(
      isCapacityError(error) ||
        [
          "unsupported_version",
          "version_probe_failed",
          "process_registry_failed",
        ].includes(error.code) ||
        (interactive &&
          /^(AUTH_|GRANT_|CLOCK_|CLEANUP_)/.test(error.code ?? ""))
        ? error.code
        : "open_failed",
      interactive && error.outcome === "outcome_unknown"
        ? "outcome_unknown"
        : "not_submitted",
    );
  }
  function submit(items, image) {
    try {
      interactive?.guard();
    } catch (error) {
      void close().catch(() => {});
      return Promise.reject(error);
    }
    if (failure || closing)
      return Promise.reject(
        protocolError("session_unavailable", "not_submitted"),
      );
    if (active)
      return Promise.reject(protocolError("session_busy", "not_submitted"));
    if (transport.readCapacity().remainingBytes < MAX_TURN_WIRE_BYTES)
      return Promise.reject(protocolError("session_capacity", "not_submitted"));
    if (usedTurns() >= turnLimit)
      return Promise.reject(protocolError("session_capacity", "not_submitted"));
    let input;
    try {
      if (image) {
        image.checkCurrent();
        input = items;
        if (items.length > 16 || serializedBytes(items) > 192 * 1024)
          throw protocolError("input_budget", "not_submitted");
      } else {
        input = buildCodexInput(items);
        if (input.some((i) => i.type !== "text"))
          throw protocolError("capability_unavailable", "not_submitted");
      }
    } catch (error) {
      return Promise.reject(error);
    }
    if (ephemeral170 || vision) admissions++;
    const result = new Promise((resolve) => {
      active = {
        resolve,
        started: false,
        items: new Map(),
        calls: new Map(),
        observed: new Map(),
        mcpBytes: 0,
        otherBytes: 0,
        wireBytes: 0,
        finalBytes: 0,
        timer: setTimeout(() => transport.fail("turn_timeout"), turnTimeoutMs),
      };
    });
    if (image) {
      const revoke = () => {
        if (image.written) transport.fail("vision_context_changed");
      };
      image.signal.addEventListener("abort", revoke, { once: true });
      active.cleanup = () => image.signal.removeEventListener("abort", revoke);
      active.assertImageCurrent = image.checkCurrent;
    }
    if (!publish({ status: "submitting", threadId })) return result;
    if (ephemeral170) {
      try {
        interactive.guard();
      } catch (error) {
        settle("outcome_unknown", error.code);
        void close().catch(() => {});
        return result;
      }
    }
    const beforeWrite =
      image &&
      (() => {
        try {
          image.checkCurrent();
        } catch {
          throw protocolError("vision_context_changed", "not_submitted");
        }
        image.written = true;
      });
    void transport.request("turn/start", { threadId, input }, beforeWrite).then(
      (response) => {
        if (!active || failure) return;
        if (
          !validTurn(response?.turn) ||
          response.turn.status !== "inProgress" ||
          turnIds.has(response.turn.id)
        )
          return transport.fail("invalid_turn_ack");
        turnIds.add(response.turn.id);
        active.id = response.turn.id;
        if (
          serializedBytes({
            ...response,
            turn: { ...response.turn, items: [] },
          }) > MAX_TURN_ENVELOPE_BYTES
        )
          return transport.fail("turn_envelope_capacity_exceeded");
        try {
          for (const item of response.turn.items) {
            checkItem(item);
            observeItem(item, "snapshot");
          }
        } catch (error) {
          return transport.fail(
            isCapacityError(error) ? error.code : "invalid_turn_ack",
          );
        }
        if (!publish({ status: "accepted", threadId, turnId: active.id }))
          return;
        try {
          for (const event of early.splice(0)) notification(event);
        } catch (error) {
          transport.fail(
            isCapacityError(error) || (interactive?.restricted && error?.code === "unsupported_event")
              ? error.code : "invalid_protocol",
          );
        }
      },
      (error) => {
        if (image && error.outcome === "not_submitted") {
          settle("not_submitted", error.code);
          return;
        }
        transport.fail("turn_submission_unknown");
      },
    );
    return result;
  }
  const session = {
    capabilities: Object.freeze({
      providerVersion: wire.providerVersion,
      ownedThread: true,
      tools: contextReady,
      images: Boolean(vision),
      resume: false,
    }),
    readTurn: () => structuredClone(state),
    readCapacity() {
      interactive?.guard();
      const capacity = transport.readCapacity();
      return {
        ...capacity,
        turnReservationBytes: MAX_TURN_WIRE_BYTES,
        usedTurns: usedTurns(),
        turnLimit,
        canSubmit:
          !active &&
          !failure &&
          !closing &&
          usedTurns() < turnLimit &&
          capacity.remainingBytes >= MAX_TURN_WIRE_BYTES,
        rotationRequired:
          capacity.remainingBytes < MAX_TURN_WIRE_BYTES || turnIds.size >= 1024,
      };
    },
    subscribe(fn) {
      interactive?.guard();
      if (typeof fn !== "function")
        throw protocolError("invalid_listener", "not_submitted");
      if (failure || closing)
        throw protocolError("session_unavailable", "not_submitted");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    submit(items) {
      if (vision)
        return Promise.reject(
          protocolError("capability_unavailable", "not_submitted"),
        );
      return submit(items);
    },
    close,
  };
  if (vision) {
    visionSessions.set(session, {
      threadId,
      assertCanPrepare() {
        if (failure || closing || active || usedTurns() >= turnLimit)
          throw protocolError("session_unavailable", "not_submitted");
      },
      async submit(proof, binding) {
        const image = takeInboundVisionInput(proof, binding, threadId);
        let turn = await submit(image.items, image);
        if (!image.written) return { status: "not_submitted" };
        try {
          image.checkCurrent();
        } catch {
          turn = {
            status: "outcome_unknown",
            code: "vision_context_changed",
            threadId,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
          };
        }
        return { ...turn, imageEvidence: "serialized_unconfirmed" };
      },
    });
  }
  return session;
}
