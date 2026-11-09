import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { realpath, access } from "node:fs/promises";
import { dirname, join, delimiter, isAbsolute } from "node:path";

const hash = (...values) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
const string = (v, max = 32768) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
const unavailable = (reason) =>
  Object.assign(new Error(`Native session unavailable: ${reason}.`), {
    code: "native_session_unavailable",
  });
const text = (row) =>
  row.blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
const human = (row) => row.role === "user" && row.from?.kind !== "agent";
const delivered = (row) =>
  human(row) &&
  !row.unsent &&
  !row.stoppedBeforeStart &&
  !row.awaitsRetry &&
  !row.sentWhileStopping &&
  !row.queued &&
  !row.pendingSend &&
  !row.deliveryState;
const interrupted = (row) =>
  row.role === "system" &&
  row.blocks.some(
    (b) => b.type === "text" && b.text === "Conversation interrupted",
  );
const millis = (value) => {
  const n = typeof value === "string" ? Date.parse(value) : value;
  return Number.isFinite(n) && n > 0
    ? n < 100_000_000_000
      ? n * 1000
      : n
    : null;
};

// The installed CLI owns transport/authentication. Resolve its sibling module at
// runtime; never bundle Orca implementation or open its credential files here.
async function installedCall({ runtimeClientPath, orcaCommand }) {
  let modulePath = runtimeClientPath;
  if (!modulePath) {
    const command = orcaCommand ?? process.env.ORCA_CLI_COMMAND ?? "orca";
    if (!string(command) || /[\r\n\0]/.test(command))
      throw unavailable("invalid CLI path");
    const candidates = isAbsolute(command)
      ? [command]
      : (process.env.PATH ?? "").split(delimiter).map((p) => join(p, command));
    for (const candidate of candidates) {
      try {
        const executable = await realpath(candidate);
        const sibling = join(
          dirname(executable),
          "..",
          "app.asar.unpacked",
          "out",
          "cli",
          "runtime",
          "client.js",
        );
        await access(sibling);
        modulePath = sibling;
        break;
      } catch {
        /* Try the next executable; never execute shell expressions. */
      }
    }
  }
  if (!modulePath || !isAbsolute(modulePath))
    throw unavailable("compatible installed Orca CLI not found");
  const { RuntimeClient } = createRequire(import.meta.url)(modulePath);
  if (typeof RuntimeClient !== "function")
    throw unavailable("unsupported runtime client");
  const client = new RuntimeClient(undefined, 10000, null, null);
  if (typeof client.call !== "function")
    throw unavailable("unsupported runtime client");
  return client.call.bind(client);
}

function binding(response, project) {
  const result = response.result;
  if (
    response.ok !== true ||
    !string(response._meta?.runtimeId) ||
    result?.worktree !== project.worktreeId ||
    !Array.isArray(result.tabs)
  )
    throw unavailable("workspace identity mismatch");
  const matches = result.tabs.filter(
    (t) => t.type === "terminal" && t.terminal === project.terminalHandle,
  );
  if (matches.length !== 1)
    throw unavailable("bound terminal missing or ambiguous");
  const tab = matches[0],
    status = tab.agentStatus,
    provider = status?.providerSession;
  if (
    !string(tab.ptyId) ||
    !string(tab.incarnationId) ||
    tab.status !== "ready" ||
    status?.terminalHandle !== project.terminalHandle ||
    status.worktreeId !== project.worktreeId ||
    status.agentType !== project.harness ||
    status.restoredUnconfirmed ||
    status.providerSessionOnly ||
    !string(tab.parentTabId) ||
    !string(tab.leafId) ||
    status.paneKey !== `${tab.parentTabId}:${tab.leafId}` ||
    !string(provider?.id) ||
    !string(provider?.transcriptPath) ||
    !["session_id", "conversation_id"].includes(provider?.key) ||
    (provider.cwd !== undefined && provider.cwd !== project.workspacePath)
  )
    throw unavailable("unverified terminal session");
  const identity = hash(
    "native-session-v1",
    response._meta.runtimeId,
    project.worktreeId,
    project.terminalHandle,
    tab.ptyId,
    tab.incarnationId,
    project.harness,
    provider.id,
    provider.transcriptPath,
  );
  return { identity, status, provider, runtimeId: response._meta.runtimeId };
}

function questions(input) {
  if (typeof input === "string") {
    if (input.length > 256_000)
      throw unavailable("question payload exceeds supported size");
    try {
      input = JSON.parse(input);
    } catch {
      throw unavailable("unsupported question payload");
    }
  }
  if (
    !Array.isArray(input?.questions) ||
    input.questions.length < 1 ||
    input.questions.length > 32
  )
    throw unavailable("unsupported question payload");
  return input.questions.map((q) => {
    if (
      !string(q?.title, 16000) ||
      (q.options !== undefined && !Array.isArray(q.options))
    )
      throw unavailable("unsupported question definition");
    const options = q.options ?? [];
    if (
      options.length > 100 ||
      !options.every((option) => string(option, 4000))
    )
      throw unavailable("unsupported question options");
    return { title: q.title, options: [...options] };
  });
}

function scan(messages, identity, agent) {
  let pending = [];
  const calls = new Set();
  const boundary = messages.findLastIndex(
    (m) => delivered(m) || interrupted(m),
  );
  for (const message of messages.slice(boundary + 1)) {
    let slot = 0;
    for (const block of message.blocks) {
      if (
        agent !== "codex" ||
        block.type !== "tool-call" ||
        block.name !== "request_user_input_async"
      )
        continue;
      const callSlot = slot++;
      if (block.callId !== undefined && !string(block.callId))
        throw unavailable("unsupported call identity");
      if (block.callId && calls.has(block.callId)) continue;
      pending.push({
        id: hash("native-question-v1", identity, message.id, callSlot),
        questions: questions(block.input),
        callId: block.callId ?? null,
        sourceRowId: message.id,
      });
      if (block.callId) calls.add(block.callId);
    }
  }
  return pending;
}

function completions(messages, source, current, lifecycle) {
  const status = current.status;
  if (
    status.state !== "done" ||
    status.interrupted ||
    (status.mainAgent?.outcome && status.mainAgent.outcome !== "success") ||
    source.status.updatedAt !== status.updatedAt ||
    source.status.state !== status.state ||
    (lifecycle && lifecycle.state !== "completed")
  )
    return [];
  const userIndex = messages.findLastIndex(delivered);
  if (userIndex < 0) return [];
  const tail = messages.slice(userIndex + 1);
  if (tail.some((m) => interrupted(m) || human(m))) return [];
  const final = tail.findLast((m) => m.role === "assistant" && text(m).trim());
  if (!final) return [];
  const finalText = text(final),
    userText = text(messages[userIndex]),
    timestamp = millis(final.timestamp);
  if (
    !string(finalText, 256000) ||
    !string(userText, 256000) ||
    timestamp === null ||
    (status.lastCompletedAssistantMessage !== undefined &&
      status.lastCompletedAssistantMessage !== finalText) ||
    (!lifecycle && status.lastCompletedAssistantMessage !== finalText)
  )
    return [];
  return [
    {
      id: hash("native-final-v1", source.identity, final.id),
      text: finalText,
      userText,
      timestamp,
    },
  ];
}

export class NativeSessionAdapter {
  constructor({ call, runtimeClientPath, orcaCommand, maxPages = 8 } = {}) {
    this.call = call;
    this.options = { runtimeClientPath, orcaCommand };
    this.maxPages = Math.max(
      1,
      Math.min(32, Number.isInteger(maxPages) ? maxPages : 8),
    );
  }

  async read(project) {
    try {
      if (
        !["codex", "claude"].includes(project?.harness) ||
        !string(project.worktreeId) ||
        !string(project.terminalHandle) ||
        !string(project.workspacePath)
      )
        throw unavailable("unsupported project binding");
      const call =
        this.call ??
        (await (this.loading ??= installedCall(this.options).catch((error) => {
          this.loading = null;
          throw error;
        })));
      const target = {
        worktree: project.worktreeId.startsWith("folder:")
          ? project.worktreeId
          : `id:${project.worktreeId}`,
      };
      const source = binding(await call("session.tabs.list", target), project);
      const rows = new Map();
      let beforeOffset,
        complete = false,
        lifecycle;
      const cursors = new Set();
      for (let page = 0; page < this.maxPages; page++) {
        const reply = await call("nativeChat.readSession", {
          agent: project.harness,
          sessionId: source.provider.id,
          transcriptPath: source.provider.transcriptPath,
          limit: 2000,
          capabilities: { transcriptPending: 1, transcriptSourceOrder: 1 },
          ...(beforeOffset === undefined ? {} : { beforeOffset }),
        });
        if (reply.ok !== true || reply._meta?.runtimeId !== source.runtimeId)
          throw unavailable("history source changed");
        const result = reply.result;
        if (result?.pending === true) break;
        if (
          result?.error ||
          !Array.isArray(result?.messages) ||
          typeof result.hasMore !== "boolean"
        )
          throw unavailable("unsupported history response");
        if (page === 0) lifecycle = result.lifecycle;
        for (const row of result.messages) {
          if (
            !string(row?.id) ||
            !Array.isArray(row.blocks) ||
            row.blocks.some((b) => !b || typeof b !== "object") ||
            row.source !== "transcript" ||
            !Number.isFinite(row.transcriptOrder)
          )
            throw unavailable("unsupported transcript rows");
          if (!rows.has(row.id)) rows.set(row.id, row);
        }
        if (
          !result.hasMore ||
          result.messages.some((m) => delivered(m) || interrupted(m))
        ) {
          complete = true;
          break;
        }
        const next = result.beforeOffset;
        if (
          !Number.isSafeInteger(next) ||
          next < 0 ||
          cursors.has(next) ||
          (beforeOffset !== undefined && next >= beforeOffset)
        )
          break;
        cursors.add(next);
        beforeOffset = next;
      }
      const current = binding(await call("session.tabs.list", target), project);
      if (source.identity !== current.identity)
        throw unavailable("terminal session changed during read");
      if (
        source.status.updatedAt !== current.status.updatedAt ||
        source.status.state !== current.status.state
      )
        complete = false;
      const messages = [...rows.values()].sort(
        (a, b) => a.transcriptOrder - b.transcriptOrder,
      );
      return {
        identity: source.identity,
        complete,
        pending: scan(messages, source.identity, project.harness),
        completions: complete
          ? completions(messages, source, current, lifecycle)
          : [],
      };
    } catch (error) {
      if (error?.code === "native_session_unavailable") throw error;
      throw unavailable("runtime read failed or unsupported Orca version");
    }
  }
}
