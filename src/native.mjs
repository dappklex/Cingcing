import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { realpath, access, open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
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

// Internal metadata reader for an explicitly selected structured owner. This
// reuses the pinned native transport loader and exposes only read operations.
export function createOwnerChatReadPort() {
  let loading;
  return async (method, params) => {
    if (
      ![
        "terminal.show",
        "session.tabs.list",
        "agent.show",
        "agentSession.history",
      ].includes(method)
    )
      throw unavailable("unsupported owner chat inspection");
    const call = await (loading ??= installedCall({}));
    return call(method, params);
  };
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

const anchorFields = [
  "worktreeId",
  "workspacePath",
  "harness",
  "providerId",
  "providerKey",
  "transcriptPath",
];
export function sameSessionAnchor(a, b) {
  return !!(
    a &&
    b &&
    a.version === 1 &&
    b.version === 1 &&
    anchorFields.every((key) => string(a[key]) && a[key] === b[key]) &&
    ["codex", "claude", "pi"].includes(a.harness) &&
    ["session_id", "conversation_id"].includes(a.providerKey) &&
    isAbsolute(a.workspacePath) &&
    isAbsolute(a.transcriptPath)
  );
}
function sessionAnchor(project, source) {
  // Missing cwd is adequate for the legacy read path, but not proof for relocation.
  if (source.provider.cwd !== project.workspacePath) return null;
  const result = {
    version: 1,
    worktreeId: project.worktreeId,
    workspacePath: project.workspacePath,
    harness: project.harness,
    providerId: source.provider.id,
    providerKey: source.provider.key,
    transcriptPath: source.provider.transcriptPath,
  };
  return sameSessionAnchor(result, result) ? result : null;
}
const failureOccurrence = (project, source, occurrence) =>
  hash(
    "native-failure-v1",
    project.worktreeId,
    project.workspacePath,
    project.harness,
    source.provider.key,
    source.provider.id,
    source.provider.transcriptPath,
    occurrence,
  );
const stoppedWithError = (status) =>
  status.state === "done" &&
  !status.interrupted &&
  !status.sessionBoundary &&
  (!status.mainAgent ||
    (status.mainAgent.state === "done" &&
      [undefined, "failure"].includes(status.mainAgent.outcome)));
function codexTerminalFault(error) {
  if (
    !error ||
    typeof error !== "object" ||
    Array.isArray(error) ||
    !string(error.message, 256000)
  )
    return false;
  const info = error.codex_error_info;
  if (info == null) return true;
  // The pinned protocol distinguishes nonfatal rollback/steering refusals from
  // provider faults. Unknown future arms are not terminal failure evidence.
  if (typeof info === "string")
    return [
      "context_window_exceeded",
      "session_budget_exceeded",
      "usage_limit_exceeded",
      "rate_limit_exceeded",
      "flex_unavailable",
      "server_overloaded",
      "model_not_found",
      "policy_capacity_unavailable",
      "cyber_policy",
      "bio_policy",
      "misalignment_policy_violation",
      "too_many_denials",
      "internal_server_error",
      "unauthorized",
      "bad_request",
      "invalid_prompt",
      "sandbox_error",
      "other",
    ].includes(info);
  if (!info || typeof info !== "object" || Array.isArray(info)) return false;
  const keys = Object.keys(info);
  if (
    keys.length !== 1 ||
    ![
      "http_connection_failed",
      "response_stream_connection_failed",
      "response_stream_disconnected",
      "response_too_many_failed_attempts",
    ].includes(keys[0])
  )
    return false;
  const detail = info[keys[0]];
  return (
    detail &&
    typeof detail === "object" &&
    !Array.isArray(detail) &&
    Object.keys(detail).every((key) => key === "http_status_code") &&
    (detail.http_status_code == null ||
      (Number.isInteger(detail.http_status_code) &&
        detail.http_status_code >= 100 &&
        detail.http_status_code <= 599))
  );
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
      userId: messages[userIndex].id,
      ...(millis(messages[userIndex].timestamp) === null
        ? {}
        : { userTimestamp: millis(messages[userIndex].timestamp) }),
      timestamp,
    },
  ];
}

// Read one finalized, bounded snapshot, never follow the final path component or
// let an append race turn readFile() into an unbounded read of a live journal.
async function providerRows(path) {
  if (!isAbsolute(path) || !path.endsWith(".jsonl"))
    throw unavailable("unsupported provider transcript path");
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let raw;
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > 64 * 1024 * 1024)
      throw unavailable("unsupported provider transcript size");
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead)
        throw unavailable("provider transcript truncated during read");
      offset += bytesRead;
    }
    const after = await file.stat();
    const named = await lstat(path);
    const same = (stat) =>
      stat.isFile() &&
      ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(
        (key) => stat[key] === before[key],
      );
    if (!same(after) || !same(named) || named.isSymbolicLink())
      throw unavailable("provider transcript changed during read");
    raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } finally {
    await file.close();
  }
  if (!raw.endsWith("\n")) throw unavailable("unfinished provider transcript");
  const rows = [];
  let start = 0;
  while (start < raw.length) {
    if (rows.length >= 100_000)
      throw unavailable("provider transcript record budget exceeded");
    const end = raw.indexOf("\n", start);
    const line = raw.slice(start, end);
    if (Buffer.byteLength(line, "utf8") > 2 * 1024 * 1024)
      throw unavailable("provider transcript line budget exceeded");
    const row = JSON.parse(line);
    if (!row || typeof row !== "object" || Array.isArray(row))
      throw unavailable("unsupported provider transcript record");
    rows.push(row);
    start = end + 1;
  }
  return rows;
}

// Pi 0.82.1 persists schema v3 ancestry and finalized assistant stopReason.
// A newer user only partitions input ownership; it never proves completion.
async function piHistory(project, source) {
  const rows = await providerRows(source.provider.transcriptPath);
  const header = rows.shift();
  if (
    header?.type !== "session" ||
    header.version !== 3 ||
    header.id !== source.provider.id ||
    header.cwd !== project.workspacePath
  )
    throw unavailable("Pi session identity mismatch");
  const entries = new Map();
  for (const row of rows) {
    if (
      !string(row.id) ||
      entries.has(row.id) ||
      !(
        row.parentId === null ||
        (string(row.parentId) && entries.has(row.parentId))
      )
    )
      throw unavailable("unsupported Pi ancestry");
    entries.set(row.id, row);
  }
  const branch = [];
  let entry = rows.at(-1);
  while (entry) {
    branch.push(entry);
    entry = entries.get(entry.parentId);
  }
  branch.reverse();
  const content = (message) =>
    typeof message?.content === "string"
      ? message.content
      : Array.isArray(message?.content)
        ? message.content
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n")
        : "";
  const users = branch.flatMap((r, i) =>
    r.type === "message" && r.message?.role === "user" ? [i] : [],
  );
  const candidates = [],
    failures = [];
  for (const [index, start] of users.entries()) {
    const historical = index < users.length - 1;
    // Forked files can contain inherited deliveries from a different session.
    if (historical && header.parentSession) continue;
    const segment = branch.slice(start + 1, users[index + 1] ?? branch.length);
    const user = branch[start];
    const final = segment.findLast((r) => r.type === "message");
    const finalText = content(final?.message),
      userText = content(user.message);
    const timestamp = millis(final?.timestamp),
      userTimestamp = millis(user.timestamp);
    const crossesBoundary = segment.some((r) =>
      ["custom_message", "branch_summary", "compaction"].includes(r.type),
    );
    if (
      !historical &&
      !crossesBoundary &&
      final?.message?.role === "assistant" &&
      final.message.stopReason === "error" &&
      string(userText, 200000) &&
      userTimestamp !== null &&
      timestamp !== null &&
      timestamp >= userTimestamp
    )
      failures.push({
        id: failureOccurrence(project, source, final.id),
        category: "provider_error",
        userText,
        userId: user.id,
        userTimestamp,
        timestamp,
      });
    if (
      final?.message?.role !== "assistant" ||
      final.message.stopReason !== "stop" ||
      final.message.errorMessage ||
      (Array.isArray(final.message.content) &&
        final.message.content.some((b) => b.type === "toolCall")) ||
      crossesBoundary ||
      !string(finalText, 256000) ||
      !string(userText, 256000) ||
      timestamp === null ||
      (historical && (userTimestamp === null || timestamp < userTimestamp))
    )
      continue;
    candidates.push({
      id: hash("pi-final-v1", source.identity, final.id),
      text: finalText,
      userText,
      userId: user.id,
      ...(userTimestamp === null ? {} : { userTimestamp }),
      timestamp,
      ...(historical ? { historical: true } : {}),
    });
  }
  return { completions: candidates.slice(-1000), failures };
}

// Orca 1.4.255 terminal history carries only the latest lifecycle. The verified
// Codex 0.167.0 rollout can instead prove a root CLI turn's explicit completion.
// Unsupported versions, inherited history and rewinds keep current-only support.
async function codexHistory(project, source) {
  const rows = await providerRows(source.provider.transcriptPath);
  const header = rows.shift();
  const meta = header?.payload;
  if (
    header?.type !== "session_meta" ||
    meta?.id !== source.provider.id ||
    (meta.session_id !== undefined && meta.session_id !== meta.id) ||
    meta.cwd !== project.workspacePath ||
    source.provider.cwd !== project.workspacePath ||
    meta.cli_version !== "0.167.0" ||
    meta.source !== "cli" ||
    meta.attached_thread ||
    [
      "forked_from_id",
      "forked_from_ordinal_exclusive",
      "parent_thread_id",
      "history_base",
      "subagent_history_start_ordinal",
    ].some((key) => meta[key] !== undefined && meta[key] !== null)
  )
    throw unavailable("unsupported Codex historical session");
  const turns = new Map();
  let active;
  for (const row of rows) {
    const payload = row.payload;
    if (
      row.type === "session_meta" ||
      row.type === "compacted" ||
      (row.type === "event_msg" &&
        ["thread_rolled_back", "context_compacted"].includes(payload?.type))
    )
      throw unavailable("unsupported Codex historical ancestry");
    if (
      row.type === "event_msg" &&
      ["task_started", "turn_started"].includes(payload?.type)
    ) {
      if (!string(payload.turn_id))
        throw unavailable("unsupported Codex turn identity");
      if (turns.has(payload.turn_id)) {
        active = turns.get(payload.turn_id);
        active.invalid = true;
      } else {
        active = {
          id: payload.turn_id,
          startedAt: millis(row.timestamp),
          invalid: false,
        };
        turns.set(active.id, active);
      }
      if (payload.root_turn_id && payload.root_turn_id !== active.id)
        active.invalid = true;
      continue;
    }
    if (!active) continue;
    if (row.type === "turn_context") {
      if (
        active.completed ||
        payload?.turn_id !== active.id ||
        payload.cwd !== project.workspacePath ||
        (payload.root_turn_id && payload.root_turn_id !== active.id)
      )
        active.invalid = true;
      else active.context = true;
    } else if (row.type === "event_msg" && payload?.type === "user_message") {
      if (active.user || active.final) active.invalid = true;
      active.user = { text: payload.message, timestamp: millis(row.timestamp) };
    } else if (
      row.type === "response_item" &&
      payload?.type === "message" &&
      payload.role === "assistant"
    ) {
      if (active.final) active.invalid = true;
      if (payload.phase === "final_answer") {
        const blocks = payload.content;
        if (
          !Array.isArray(blocks) ||
          !blocks.length ||
          blocks.some(
            (b) => b?.type !== "output_text" || typeof b.text !== "string",
          )
        )
          active.invalid = true;
        else
          active.final = {
            text: blocks.map((b) => b.text).join("\n"),
            timestamp: millis(row.timestamp),
          };
      }
    } else if (row.type === "event_msg" && payload?.type === "error") {
      // A transient error is not a stopped turn; require its terminal event.
      active.hadError = true;
    } else if (row.type === "event_msg" && payload?.type === "turn_aborted") {
      active.invalid = true;
    } else if (
      row.type === "event_msg" &&
      ["task_complete", "turn_complete"].includes(payload?.type)
    ) {
      if (
        active.completed ||
        !active.context ||
        !active.user ||
        payload.turn_id !== active.id ||
        (payload.root_turn_id && payload.root_turn_id !== active.id)
      )
        active.invalid = true;
      if (payload.error != null) {
        if (!codexTerminalFault(payload.error)) active.invalid = true;
        else active.failure = true;
      } else if (
        active.hadError ||
        !active.final ||
        !string(payload.last_agent_message, 100000) ||
        payload.last_agent_message !== active.final.text
      )
        active.invalid = true;
      active.completed = millis(row.timestamp);
      // Keep ownership until the next explicit start, so conflicting duplicate
      // completions or output after completion invalidate the same turn.
    }
  }
  const failures = [...turns.values()]
    .flatMap((turn) => {
      if (
        turn.invalid ||
        !turn.failure ||
        !turn.context ||
        !turn.user ||
        !Number.isFinite(turn.startedAt) ||
        !Number.isFinite(turn.user.timestamp) ||
        !Number.isFinite(turn.completed) ||
        turn.startedAt > turn.user.timestamp ||
        turn.user.timestamp > turn.completed ||
        !string(turn.user.text, 200000)
      )
        return [];
      return [
        {
          id: failureOccurrence(project, source, turn.id),
          category: "provider_error",
          turnId: turn.id,
          userId: hash("codex-history-user-v1", source.identity, turn.id),
          userText: turn.user.text,
          userTimestamp: turn.user.timestamp,
          timestamp: turn.completed,
        },
      ];
    })
    .slice(-1000);
  const completions = [...turns.values()]
    .flatMap((turn) => {
      const { user, final, completed, startedAt } = turn;
      if (
        turn.invalid ||
        turn.failure ||
        !turn.context ||
        !user ||
        !final ||
        startedAt === null ||
        user.timestamp === null ||
        final.timestamp === null ||
        !Number.isFinite(completed) ||
        startedAt > user.timestamp ||
        user.timestamp > final.timestamp ||
        final.timestamp > completed ||
        !string(user.text, 200000) ||
        !string(final.text, 100000)
      )
        return [];
      return [
        {
          id: hash("codex-history-final-v1", source.identity, turn.id),
          userId: hash("codex-history-user-v1", source.identity, turn.id),
          text: final.text,
          userText: user.text,
          userTimestamp: user.timestamp,
          timestamp: final.timestamp,
          historical: true,
        },
      ];
    })
    .slice(-1000);
  return { completions, failures };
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

  async locate(project, anchor, { exclusive = false } = {}) {
    if (
      !sameSessionAnchor(anchor, anchor) ||
      ["worktreeId", "workspacePath", "harness"].some(
        (key) => anchor[key] !== project[key],
      )
    )
      return null;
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
    const inspect = (response) => {
      if (response.ok !== true || !Array.isArray(response.result?.tabs))
        return null;
      // A live old handle is not a restart. Never silently switch an active binding.
      if (
        response.result.tabs.some((t) => t.terminal === project.terminalHandle)
      )
        return null;
      if (
        exclusive &&
        response.result.tabs.some(
          (t) => t.type === "agent-session" && t.agent === project.harness,
        )
      )
        return null;
      const matches = [];
      for (const tab of response.result.tabs) {
        if (tab.type !== "terminal" || !string(tab.terminal)) continue;
        try {
          const candidate = { ...project, terminalHandle: tab.terminal };
          const source = binding(response, candidate);
          if (sameSessionAnchor(sessionAnchor(candidate, source), anchor))
            matches.push({ terminalHandle: tab.terminal, source, tab });
        } catch {
          /* Unverified candidates are never routing evidence. */
        }
      }
      return matches.length === 1 ? matches[0] : null;
    };
    const before = inspect(await call("session.tabs.list", target));
    if (!before) return null;
    const after = inspect(await call("session.tabs.list", target));
    if (
      !after ||
      before.source.identity !== after.source.identity ||
      (exclusive &&
        before.source.status.paneKey !== after.source.status.paneKey)
    )
      return null;
    return {
      terminalHandle: after.terminalHandle,
      ...(exclusive
        ? {
            incarnationId: after.tab.incarnationId,
            ptyId: after.tab.ptyId,
            paneKey: after.source.status.paneKey,
            runtimeId: after.source.runtimeId,
          }
        : {}),
      sessionAnchor: { ...anchor },
    };
  }

  async read(project) {
    try {
      if (
        !["codex", "claude", "pi"].includes(project?.harness) ||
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
      if (project.harness === "pi") {
        const evidence = await piHistory(project, source);
        const current = binding(
          await call("session.tabs.list", target),
          project,
        );
        if (source.identity !== current.identity)
          throw unavailable("terminal session changed during read");
        const complete =
          source.status.updatedAt === current.status.updatedAt &&
          source.status.state === current.status.state;
        return {
          identity: source.identity,
          sessionAnchor: sessionAnchor(project, source),
          complete,
          pending: [],
          completionSupport: "pi-session-v3",
          failures:
            complete &&
            stoppedWithError(source.status) &&
            stoppedWithError(current.status)
              ? evidence.failures
              : [],
          completions: complete
            ? evidence.completions.filter(
                (candidate) =>
                  candidate.historical ||
                  (current.status.state === "done" &&
                    !current.status.interrupted &&
                    (!current.status.mainAgent?.outcome ||
                      current.status.mainAgent.outcome === "success")),
              )
            : [],
        };
      }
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
      const historical =
        project.harness === "codex"
          ? await codexHistory(project, source).catch(() => null)
          : null;
      const current = binding(await call("session.tabs.list", target), project);
      if (source.identity !== current.identity)
        throw unavailable("terminal session changed during read");
      const stable =
        source.status.updatedAt === current.status.updatedAt &&
        source.status.state === current.status.state;
      if (!stable) complete = false;
      const messages = [...rows.values()].sort(
        (a, b) => a.transcriptOrder - b.transcriptOrder,
      );
      // Activity evidence for the latest delivered human input: the cursor is
      // stable across reads that only reword stored questions, and moves on
      // any new observable transcript row or agent status movement.
      const userIndex = messages.findLastIndex(delivered);
      const turn = userIndex < 0 ? null : messages.slice(userIndex + 1);
      const currentTurn =
        turn === null
          ? null
          : {
              userRowId: messages[userIndex].id,
              userText: text(messages[userIndex]),
              userTimestamp: millis(messages[userIndex].timestamp),
              tailRows: turn.length,
              lastRowId: turn.at(-1)?.id ?? null,
              lastRowTimestamp: millis(turn.at(-1)?.timestamp) ?? null,
              agentState:
                typeof current.status.state === "string"
                  ? current.status.state
                  : null,
              agentUpdatedAt: Number.isFinite(current.status.updatedAt)
                ? current.status.updatedAt
                : null,
              interrupted: !!current.status.interrupted,
              stable,
              cursor: hash(
                "native-activity-v1",
                source.identity,
                messages[userIndex].id,
                turn.length,
                turn.at(-1)?.id ?? null,
                turn.at(-1)?.transcriptOrder ?? null,
                millis(turn.at(-1)?.timestamp) ?? null,
                turn.at(-1) ? text(turn.at(-1)) : null,
                current.status.state,
                current.status.updatedAt,
              ),
            };
      const proven =
        stable && historical !== null ? historical.completions : [];
      const failures = stable && historical !== null ? historical.failures : [];
      const latest = complete
        ? completions(messages, source, current, lifecycle).filter(
            (candidate) =>
              !failures.some((failure) => {
                // A latest lifecycle ID or shifted physical-record timestamps
                // do not bind fallback rows to a distinct successful turn. On a
                // conflicting input, withhold this weak path; independently
                // proven successful rollout completions remain additive below.
                return (
                  (string(lifecycle?.turnId) &&
                    lifecycle.turnId === failure.turnId) ||
                  candidate.userText.replace(/\r\n/g, "\n").trim() ===
                    failure.userText.replace(/\r\n/g, "\n").trim()
                );
              }),
          )
        : [];
      return {
        identity: source.identity,
        sessionAnchor: sessionAnchor(project, source),
        complete,
        pending: scan(messages, source.identity, project.harness),
        currentTurn,
        failures,
        completionSupport:
          historical === null ? "current-turn-only" : "codex-rollout-0.167.0",
        // History is additive: a strict historical schema must not remove an
        // independently verified current final from the existing read path.
        completions: [
          ...proven,
          ...latest.filter(
            (candidate) =>
              !proven.some(
                (prior) =>
                  prior.userText === candidate.userText &&
                  prior.text === candidate.text &&
                  prior.userTimestamp === candidate.userTimestamp,
              ),
          ),
        ].slice(-1000),
      };
    } catch (error) {
      if (error?.code === "native_session_unavailable") throw error;
      throw unavailable("runtime read failed or unsupported Orca version");
    }
  }
}
