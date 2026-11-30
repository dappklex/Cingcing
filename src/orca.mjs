import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";
import { SESSION_MAIL_SEAT_TITLE } from "./session-mail.mjs";
const execute = promisify(execFile);

export class OrcaAdapter {
  constructor({
    run = execute,
    command = process.env.ORCA_CLI_COMMAND ||
      (process.env.ORCA_DEV_REPO_ROOT
        ? "orca-dev"
        : process.platform === "linux"
          ? "orca-ide"
          : "orca"),
  } = {}) {
    this.run = run;
    this.executable = command;
  }
  async call(args, cwd, signal) {
    signal?.throwIfAborted();
    let response;
    try {
      const { stdout } = await this.run(this.executable, [...args, "--json"], {
        cwd,
        signal,
        shell: false,
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024,
      });
      response = JSON.parse(stdout);
    } catch (error) {
      // Normal CLI refusals exit nonzero but still carry the official JSON envelope.
      // A killed process or broken transport cannot prove that input was rejected.
      if (!Number.isInteger(error.code) || error.killed || error.signal)
        throw error;
      try {
        response = JSON.parse(error.stdout);
      } catch {
        throw error;
      }
      if (
        !(response?.ok === false && typeof response.error?.code === "string") &&
        !(response?.ok === true && response.result?.send?.accepted === false)
      )
        throw error;
    }
    if (!response || typeof response !== "object")
      throw new Error("Orca 返回格式无效");
    if (response.ok === false || response.error) {
      const error = new Error(response.error?.code || "Orca 请求失败");
      error.code = response.error?.code;
      throw error;
    }
    return response.result ?? response;
  }
  async workspaces({ strict = false } = {}) {
    const result = await this.call(["worktree", "list"]);
    if (strict && (!Array.isArray(result.worktrees) || result.truncated === true))
      throw new Error("Orca worktree inventory unavailable");
    return result.worktrees ?? [];
  }
  // master-owner-follow: the project-authorized main workspace — the only
  // Orca-supported "trusted Master seat". Orca exposes no master flag at
  // all, so the identity is derived exclusively from supported evidence:
  // a non-archived worktree of the SAME repo (repoId prefix of the bound
  // worktree id) that itself carries isMainWorktree === true, on the local
  // host, whose row id matches `<repoId>::<path>`. Anything else — zero
  // rows, several rows, a name-only match, a derived subtree, another
  // project — is no master at all. When the bound workspace already IS the
  // main workspace there is no second pool to fetch (null).
  async authorizedMainWorkspace(project, { strict = false } = {}) {
    const separator = project.worktreeId.indexOf("::");
    const repoId = separator > 0 ? project.worktreeId.slice(0, separator) : null;
    if (!repoId) return null;
    const worktrees = await this.workspaces({ strict });
    const mains = (worktrees ?? []).filter(
      (w) =>
        w.repoId === repoId &&
        w.isMainWorktree === true &&
        !w.isArchived &&
        (!w.hostId || w.hostId === "local") &&
        typeof w.path === "string" &&
        w.path.length > 0 &&
        w.id === `${repoId}::${w.path}`,
    );
    if (strict && mains.length > 1)
      throw new Error("Orca main worktree inventory is ambiguous");
    const otherMains = mains.filter((w) => w.id !== project.worktreeId);
    return otherMains.length === 1
      ? { worktreeId: otherMains[0].id, workspacePath: otherMains[0].path }
      : null;
  }
  async terminals(project, { strict = false } = {}) {
    const result = await this.call(
      [
        "terminal",
        "list",
        "--worktree",
        project.worktreeId.startsWith("folder:")
          ? project.worktreeId
          : `id:${project.worktreeId}`,
      ],
      project.workspacePath,
    );
    if (strict && (!Array.isArray(result.terminals) || result.truncated === true))
      throw new Error("Orca terminal inventory unavailable");
    return result.terminals ?? [];
  }
  // Orchestration worker pages (spec §3.2 / R2-05). Real Orca ≥1.4.281
  // contract: workers[].terminal carries the handle, pagination rides
  // result.nextCursor (sent back as --cursor), and every page restates
  // scope.source. The set holds the terminals still occupied by the
  // orchestration layer. A handle row releases its terminal only when the
  // run is one this code knows ended AND the row says the terminal was
  // released (and no longer reports liveness) — retained, release_unknown,
  // missing fields and failed runs stay conservatively occupied. A
  // handle-less row is a dispatch record with no terminal left to occupy:
  // it is history — safe to ignore — ONLY when its state is a known end
  // state AND it carries no live-occupancy evidence (review round 3, F2:
  // an active/unknown state must never be waved through on the strength
  // of an ended liveness alone). Any page that cannot prove the range is
  // complete (missing scope, unknown row structure, failed call, repeated
  // cursor, malformed cursor, page cap reached) forbids the automatic
  // modes this round.
  static #WORKER_DONE_STATES = new Set(["succeeded", "stopped", "abandoned"]);
  // Handle-less history: done states plus failed (nothing left to hold).
  static #WORKER_HISTORY_STATES = new Set([
    ...OrcaAdapter.#WORKER_DONE_STATES,
    "failed",
  ]);
  static #WORKER_ENDED_LIVENESS = new Set(["exited", "unverifiable"]);
  static #workerReleased(worker) {
    return (
      OrcaAdapter.#WORKER_DONE_STATES.has(worker?.state) &&
      worker?.terminalState === "released" &&
      worker?.liveness !== "live"
    );
  }
  async listWorkerTerminals(signal) {
    const workerTerminals = new Set();
    let autoAllowed = true;
    let complete = false;
    let cursor;
    const seenCursors = new Set();
    for (let page = 0; page < 64 && !complete; ++page) {
      let result;
      try {
        result = await this.call(
          [
            "orchestration",
            "worker-list",
            "--environment",
            "local",
            ...(cursor ? ["--cursor", cursor] : []),
          ],
          undefined,
          AbortSignal.any([
            AbortSignal.timeout(8000),
            ...(signal ? [signal] : []),
          ]),
        );
      } catch {
        // An interrupted page leaves the range unproven: keep what the
        // earlier pages saw, but never let an automatic mode run on it.
        autoAllowed = false;
        break;
      }
      if (!Array.isArray(result?.workers)) {
        // Page structure unknown — the rows cannot be classified.
        autoAllowed = false;
        break;
      }
      for (const worker of result.workers) {
        // R1 (integrated-candidate ruling): a terminal field that is
        // EXPLICITLY present but not a string is malformed page data —
        // the row can be neither trusted as occupancy nor read as
        // released history, so the automatic modes stay off. Occupancy
        // other rows already proved is kept, and a normal missing field
        // (undefined/null) keeps the handle-less history path below.
        if (
          worker?.terminal !== undefined &&
          worker?.terminal !== null &&
          typeof worker.terminal !== "string"
        )
          autoAllowed = false;
        const handle =
          typeof worker?.terminal === "string" && worker.terminal
            ? worker.terminal
            : typeof worker?.handle === "string" && worker.handle
              ? worker.handle
              : null;
        if (!handle) {
          // A handle-less row is history, not occupancy, only when its
          // state is a recognised end state AND it reports no liveness
          // beyond the ended kinds (F2: state and liveness must BOTH say
          // ended; an active/unknown state keeps the round conservative
          // even when liveness says exited/unverifiable, and a live row
          // is evidence no matter its state). `failed` is included here —
          // the real host carries failed handle-less rows, and without a
          // terminal there is nothing left to hold — while a HANDLE row
          // keeps the stricter #workerReleased gate.
          const stateEnded = OrcaAdapter.#WORKER_HISTORY_STATES.has(
            worker?.state,
          );
          const livenessEnded =
            OrcaAdapter.#WORKER_ENDED_LIVENESS.has(worker?.liveness);
          if (!(stateEnded && livenessEnded)) autoAllowed = false;
          continue;
        }
        if (!OrcaAdapter.#workerReleased(worker))
          workerTerminals.add(handle);
      }
      if (result?.scope?.source !== "all") autoAllowed = false;
      const next = result?.nextCursor;
      if (next === null || next === undefined || next === "") {
        // The real protocol ends the range with an absent or empty cursor.
        complete = true;
        break;
      }
      if (typeof next !== "string") {
        // F3: any other type is a malformed page, not the end of the
        // range — the pages seen so far stay proven, but the round is not
        // trustworthy enough for an automatic mode.
        autoAllowed = false;
        break;
      }
      if (seenCursors.has(next)) {
        // The host is repeating itself: the pages cannot be trusted.
        autoAllowed = false;
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }
    if (!complete) autoAllowed = false;
    return { workerTerminals, autoAllowed };
  }
  // ---- Session mail (structured-session business channel) ----
  // Structured orchestration sessions visible on this host. `agent list` is
  // the only supported view that discriminates kind "chat" explicitly.
  async sessions() {
    const result = await this.call(["agent", "list"]);
    if (!Array.isArray(result?.agents) || result.truncated === true)
      throw new Error("Orca session inventory unavailable");
    return result.agents
      .filter(
        (a) =>
          typeof a?.orcaSessionId === "string" &&
          a.orcaSessionId,
      )
      .map((a) => ({
        orcaSessionId: a.orcaSessionId,
        kind: a.kind,
        agent: typeof a.agent === "string" ? a.agent : "",
        state: typeof a.state === "string" ? a.state : "",
        title: typeof a.title === "string" ? a.title : "",
        worktreeId: typeof a.worktreeId === "string" ? a.worktreeId : null,
        hostId: typeof a.hostId === "string" ? a.hostId : null,
      }));
  }
  // The project's dedicated mail-seat terminal: created WITHOUT an agent, it
  // is a mailbox seat, not a worker. It never appears as a binding candidate
  // (no agentIdentity) and is never closed here.
  async createSeat(project) {
    const result = await this.call(
      [
        "terminal",
        "create",
        "--worktree",
        `id:${project.worktreeId}`,
        "--title",
        SESSION_MAIL_SEAT_TITLE,
        "--keep-open",
      ],
      project.workspacePath,
    );
    const handle = result?.terminal?.handle ?? result?.handle;
    if (typeof handle !== "string" || !handle)
      throw new Error("Orca 未返回席位终端句柄");
    return { handle };
  }
  // Send one mail from the seat to a structured session. Only a BARE caller
  // (the production plugin worker context) may pass --from: a caller that
  // already has a session identity is refused by the host as identity theft.
  async sendSessionMail({ fromHandle, toSessionId, subject, body }) {
    const result = await this.call([
      "orchestration",
      "send",
      "--from",
      fromHandle,
      "--to",
      `orca_session_id:${toSessionId}`,
      "--subject",
      subject,
      "--body",
      body,
      "--json",
      "--full",
    ]);
    const message = result?.message;
    if (
      typeof message?.id !== "string" || !message.id ||
      message.from_handle !== fromHandle ||
      message.to_handle !== `orca_session_id:${toSessionId}` ||
      message.subject !== subject
    ) throw new Error("Orca 发送回执无法核对");
    return {
      messageId: message.id,
      requestId: result?.mutation?.requestId ?? null,
    };
  }
  async sessionInbox(handle) {
    const result = await this.call([
      "orchestration",
      "inbox",
      "--terminal",
      handle,
      "--json",
      "--full",
    ]);
    return (result?.messages ?? []).map((m) => ({
      id: typeof m?.id === "string" ? m.id : null,
      threadId: typeof m?.thread_id === "string" ? m.thread_id : null,
      fromHandle: typeof m?.from_handle === "string" ? m.from_handle : null,
      toHandle: typeof m?.to_handle === "string" ? m.to_handle : null,
      subject: typeof m?.subject === "string" ? m.subject : "",
      body: typeof m?.body === "string" ? m.body : "",
      createdAt: typeof m?.created_at === "string" ? m.created_at : null,
    }));
  }
  // Read-only reconciliation for the crash window between host acceptance and
  // a locally recorded receipt: completed replays the recorded receipt,
  // pending/absent prove nothing.
  async requestShow(requestId) {
    return await this.call([
      "orchestration",
      "request-show",
      "--request",
      requestId,
      "--json",
    ]);
  }
  async targets(project) {
    const core = {
      id: project.worktreeId,
      path: project.workspacePath,
      displayName: project.name,
    };
    const separator = project.worktreeId.indexOf("::");
    const repoId =
      separator > 0 ? project.worktreeId.slice(0, separator) : null;
    const workspaces = [core];
    if (repoId) {
      for (const workspace of await this.workspaces()) {
        if (
          workspace.id !== core.id &&
          workspace.repoId === repoId &&
          typeof workspace.path === "string" &&
          workspace.path.length > 0 &&
          workspace.id === `${repoId}::${workspace.path}` &&
          (!workspace.hostId || workspace.hostId === "local") &&
          !workspace.isArchived
        )
          workspaces.push(workspace);
      }
    }
    const targets = [],
      handles = new Set();
    for (const workspace of workspaces) {
      let terminals;
      try {
        terminals = await this.terminals({
          worktreeId: workspace.id,
          workspacePath: workspace.path,
        });
      } catch {
        // A child can disappear between inventory and inspection. Never substitute
        // a different workspace or a focused terminal for the missing target.
        continue;
      }
      for (const terminal of terminals) {
        if (
          terminal.worktreeId !== workspace.id ||
          !["codex", "claude", "pi"].includes(terminal.agentIdentity) ||
          typeof terminal.handle !== "string" ||
          !terminal.handle ||
          handles.has(terminal.handle)
        )
          continue;
        handles.add(terminal.handle);
        const label =
          typeof workspace.displayName === "string" &&
          workspace.displayName.trim()
            ? workspace.displayName.slice(0, 160)
            : basename(workspace.path);
        targets.push({
          id: terminal.handle,
          label: `${label} · ${terminal.agentIdentity}${terminal.handle === project.terminalHandle ? " · 负责人" : ""}`,
          terminalHandle: terminal.handle,
          worktreeId: workspace.id,
          workspacePath: workspace.path,
          harness: terminal.agentIdentity,
        });
      }
    }
    return targets;
  }
  async command(project, text) {
    if (
      !["/clear", "/new"].includes(text) ||
      !["codex", "claude", "pi"].includes(project.harness)
    )
      throw new Error("仅支持清空当前会话上下文的原生命令。");
    const native =
      project.harness === "pi"
        ? "/new"
        : project.harness === "claude"
          ? "/clear"
          : text;
    return this.send(project, native);
  }
  async send(project, text, handoff) {
    try {
      const terminals = await this.terminals(project);
      const terminal = terminals.find(
        (t) =>
          t.handle === project.terminalHandle &&
          t.worktreeId === project.worktreeId &&
          t.agentIdentity === project.harness,
      );
      if (
        handoff &&
        (!terminal ||
          terminal.connected !== true ||
          terminal.writable !== true ||
          terminal.orphaned === true ||
          terminal.executionHostId !== "local" ||
          terminal.worktreePath !== project.workspacePath ||
          terminal.incarnationId !== handoff.incarnationId ||
          terminal.ptyId !== handoff.ptyId)
      )
        return { status: "blocked", errorCode: "owner_handoff_revoked" };
      if (!terminal)
        return {
          status: "blocked",
          errorCode: "terminal_binding_missing",
          error: "负责人会话已变化，请在插件中重新绑定。",
        };
      const screen = await this.call(
        ["terminal", "read", "--terminal", project.terminalHandle, "--screen"],
        project.workspacePath,
      );
      if (
        project.harness === "pi" &&
        text !== "/new" &&
        screen.terminal?.tail?.some((line) =>
          /^\s*Warning: No models available\./.test(line),
        ) &&
        /\bunknown\s*$/.test(
          screen.terminal.tail.filter((line) => line.trim()).at(-1) ?? "",
        )
      )
        return {
          status: "blocked",
          error: "Pi 未配置可用模型，请先在该 Pi 会话完成 /login 和模型配置。",
        };
    } catch {
      return { status: "blocked", error: "无法确认负责人会话，未发送。" };
    }
    try {
      try {
        handoff?.check();
      } catch {
        return { status: "blocked", errorCode: "owner_handoff_revoked" };
      }
      const result = await this.call(
        [
          "terminal",
          "send",
          "--terminal",
          project.terminalHandle,
          "--text",
          text,
          "--enter",
          "--wait-submit",
          "2",
        ],
        project.workspacePath,
      );
      const receipt = result.send ?? result;
      const prompt = receipt.prompt ?? receipt.receipt ?? receipt;
      const stages = prompt.stages ?? [];
      const started = stages.some(
        (stage) =>
          (typeof stage === "string" ? stage : (stage.stage ?? stage.kind)) ===
          "turn_started",
      );
      const accepted = receipt.accepted ?? prompt.accepted;
      if (handoff) {
        const acknowledged = stages.some(
          (s) =>
            (typeof s === "string" ? s : (s.stage ?? s.kind)) ===
            "input_accepted",
        );
        if (
          typeof prompt.requestId !== "string" ||
          !prompt.requestId.trim() ||
          accepted !== true ||
          (!started && !acknowledged)
        ) {
          return {
            status: "uncertain",
            ...(typeof prompt.requestId === "string"
              ? { requestId: prompt.requestId }
              : {}),
          };
        }
      }
      return {
        status: started
          ? "turn_started"
          : accepted === true
            ? "input_accepted"
            : accepted === false
              ? "blocked"
              : "uncertain",
        requestId: prompt.requestId,
      };
    } catch (error) {
      return {
        status: ["agent_prompt_blocked", "terminal_handle_stale"].includes(
          error.code,
        )
          ? "blocked"
          : "uncertain",
        error:
          error.code || "提交结果不确定，请检查桌面会话，系统不会自动重发。",
      };
    }
  }
  async provision(directory, _brief, { signal } = {}) {
    await this.call(["repo", "add", "--path", directory], directory, signal);
    const current = await this.call(["worktree", "current"], directory, signal);
    const worktree = current.worktree;
    if (!worktree?.id)
      throw new Error("项目已创建，但无法取得 Orca 工作区身份。");
    const prompt =
      "Cingcing 正在为本项目初始化负责人通讯能力。请等待后续包含项目目标、沟通规范和工具的初始化消息；此时仅确认就绪，不开始项目工作。";
    const result = await this.call(
      [
        "agent",
        "launch",
        "--agent",
        "codex",
        "--worktree",
        `id:${worktree.id}`,
        "--surface",
        "terminal",
        "--prompt",
        prompt,
      ],
      directory,
      signal,
    );
    const launch = result.launch ?? result;
    const handle = launch.outcome?.handle;
    if (!handle) throw new Error("项目已创建，请在面板中绑定负责人会话。");
    return { worktreeId: worktree.id, terminalHandle: handle };
  }
}
