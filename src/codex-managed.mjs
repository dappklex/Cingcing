// Not registered with any live executor. Only newly created, privately owned threads.
import { mkdtemp, chmod, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  CodexStdio,
  protocolError,
  probeCodexVersion,
} from "./codex-stdio.mjs";
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const string = (v, max = 4096) =>
  typeof v === "string" &&
  !!v.trim() &&
  !v.includes("\0") &&
  v.isWellFormed() &&
  Buffer.byteLength(v) <= max;
const only = (o, keys) =>
  object(o) && Object.keys(o).every((k) => keys.includes(k));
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
  if (
    !only(options, [
      "executable",
      "cwd",
      "model",
      "contract",
      "requestTimeoutMs",
      "turnTimeoutMs",
    ])
  )
    throw protocolError("capability_unavailable", "not_submitted");
  const { executable, model, contract } = options;
  if (
    !string(executable) ||
    !isAbsolute(executable) ||
    !string(options.cwd) ||
    !isAbsolute(options.cwd) ||
    !string(model, 200) ||
    !string(contract, 8192)
  )
    throw protocolError("invalid_options", "not_submitted");
  const requestTimeoutMs = bound(options.requestTimeoutMs, 10000),
    turnTimeoutMs = bound(options.turnTimeoutMs, 300000);
  let cwd, home;
  try {
    cwd = await realpath(options.cwd);
    home = await realpath(
      await mkdtemp(join(tmpdir(), "cingcing-codex-owned-")),
    );
    await chmod(home, 0o700);
  } catch {
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
    throw protocolError("private_workspace_unavailable", "not_submitted");
  }
  const env = {
    PATH: process.env.PATH ?? "",
    LANG: "C.UTF-8",
    CODEX_HOME: home,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  let transport, closing, threadId, active, threadNotice;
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
        fn(structuredClone(state));
      } catch {}
    }
  };
  const settle = (status, code, text = "") => {
    if (!active) return;
    clearTimeout(active.timer);
    const resolve = active.resolve;
    const next = {
      status,
      threadId,
      ...(active.id ? { turnId: active.id } : {}),
      ...(code ? { code } : {}),
      ...(status === "completed" ? { text } : {}),
    };
    active = null;
    publish(next);
    resolve(structuredClone(next));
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
    if (
      !object(item) ||
      !string(item.id) ||
      !["userMessage", "agentMessage", "reasoning", "plan"].includes(item.type)
    )
      throw protocolError("unsupported_item");
    if (
      item.type === "agentMessage" &&
      (typeof item.text !== "string" ||
        ![null, "commentary", "final_answer"].includes(item.phase))
    )
      throw protocolError("invalid_item");
  };
  const checkTerminalItems = (turn) => {
    const terminalItems = new Map();
    for (const item of turn.items) {
      checkItem(item);
      if (terminalItems.has(item.id)) throw protocolError("conflicting_final");
      terminalItems.set(item.id, item);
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
        if (
          typeof item.text !== "string" ||
          !item.text.isWellFormed() ||
          Buffer.byteLength(item.text) > 128 * 1024
        )
          throw protocolError("output_budget");
        texts.push(item.text);
      }
    }
    const text = texts.join("\n");
    if (Buffer.byteLength(text) > 128 * 1024)
      throw protocolError("output_budget");
    return text;
  };
  const notification = ({ method, params }) => {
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
      ![
        "turn/started",
        "turn/completed",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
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
    if (method === "turn/started") {
      if (
        !validTurn(params.turn) ||
        params.turn.status !== "inProgress" ||
        active.started
      )
        throw protocolError("invalid_turn_start");
      active.started = true;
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
    } else {
      checkItem(params.item);
      const item = params.item;
      if (
        method === "item/completed" &&
        item.type === "agentMessage" &&
        item.phase === "final_answer"
      ) {
        if (!item.text.isWellFormed() || active.items.has(item.id))
          throw protocolError("invalid_item");
        active.finalBytes += Buffer.byteLength(item.text);
        if (active.finalBytes > 128 * 1024 || active.items.size >= 128)
          throw protocolError("output_budget");
        active.items.set(item.id, {
          type: item.type,
          id: item.id,
          phase: item.phase,
          text: item.text,
        });
      }
    }
  };
  const close = () =>
    (closing ??= (async () => {
      if (transport) await transport.close();
      try {
        await rm(home, { recursive: true, force: true });
      } catch {
        throw protocolError("private_cleanup_failed");
      }
    })());
  try {
    const version = await probeCodexVersion({
      executable,
      cwd,
      env,
      timeoutMs: requestTimeoutMs,
    });
    if (version.trim() !== "codex-cli 0.167.0")
      throw protocolError("unsupported_version", "not_submitted");
    transport = new CodexStdio({
      executable,
      cwd,
      env,
      timeoutMs: requestTimeoutMs,
      onNotification: notification,
      onFailure: fail,
    });
    const initialized = await transport.request("initialize", {
      clientInfo: {
        name: "cingcing-owned",
        title: "Cingcing managed session",
        version: "0.1.0",
      },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    if (
      !object(initialized) ||
      !string(initialized.userAgent) ||
      initialized.codexHome !== home ||
      !string(initialized.platformFamily) ||
      !string(initialized.platformOs)
    )
      throw protocolError("invalid_initialize");
    transport.notify("initialized");
    const response = await transport.request("thread/start", {
      cwd,
      model,
      developerInstructions: contract,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    });
    const thread = response?.thread;
    if (
      failure ||
      !object(thread) ||
      !string(thread.id) ||
      thread.cwd !== cwd ||
      response.cwd !== cwd ||
      response.model !== model ||
      thread.model !== model ||
      thread.cliVersion !== "0.167.0" ||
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
    threadId = thread.id;
    for (const event of earlyThread) notification(event);
    publish({ status: "ready", threadId });
  } catch (error) {
    // A probe with unconfirmed exit may still own this directory. Do not erase
    // its state or downgrade uncertainty to an ordinary cleaned-up rejection.
    if (error.code === "close_unconfirmed")
      throw protocolError("close_unconfirmed");
    await close();
    throw protocolError(
      ["unsupported_version", "version_probe_failed"].includes(error.code)
        ? error.code
        : "open_failed",
      "not_submitted",
    );
  }
  return {
    capabilities: Object.freeze({
      providerVersion: "0.167.0",
      ownedThread: true,
      tools: false,
      images: false,
      resume: false,
    }),
    readTurn: () => structuredClone(state),
    subscribe(fn) {
      if (typeof fn !== "function")
        throw protocolError("invalid_listener", "not_submitted");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    submit(items) {
      if (failure || closing)
        return Promise.reject(
          protocolError("session_unavailable", "not_submitted"),
        );
      if (active)
        return Promise.reject(protocolError("session_busy", "not_submitted"));
      if (turnIds.size >= 1024)
        return Promise.reject(
          protocolError("session_capacity", "not_submitted"),
        );
      let input;
      try {
        input = buildCodexInput(items);
        if (input.some((i) => i.type !== "text"))
          throw protocolError("capability_unavailable", "not_submitted");
      } catch (error) {
        return Promise.reject(error);
      }
      const result = new Promise((resolve) => {
        active = {
          resolve,
          started: false,
          items: new Map(),
          finalBytes: 0,
          timer: setTimeout(
            () => transport.fail("turn_timeout"),
            turnTimeoutMs,
          ),
        };
      });
      publish({ status: "submitting", threadId });
      void transport.request("turn/start", { threadId, input }).then(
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
          publish({ status: "accepted", threadId, turnId: active.id });
          try {
            for (const event of early.splice(0)) notification(event);
          } catch {
            transport.fail("invalid_protocol");
          }
        },
        () => transport.fail("turn_submission_unknown"),
      );
      return result;
    },
    close,
  };
}
