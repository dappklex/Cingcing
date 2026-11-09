import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
    this.command = command;
  }
  async call(args, cwd, signal) {
    signal?.throwIfAborted();
    let response;
    try {
      const { stdout } = await this.run(this.command, [...args, "--json"], {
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
  async workspaces() {
    const result = await this.call(["worktree", "list"]);
    return result.worktrees ?? [];
  }
  async terminals(project) {
    const result = await this.call(
      ["terminal", "list", "--worktree", `id:${project.worktreeId}`],
      project.workspacePath,
    );
    return result.terminals ?? [];
  }
  async send(project, text) {
    try {
      const terminals = await this.terminals(project);
      const terminal = terminals.find(
        (t) =>
          t.handle === project.terminalHandle &&
          t.worktreeId === project.worktreeId &&
          t.agentIdentity === project.harness,
      );
      if (!terminal)
        return {
          status: "blocked",
          error: "负责人会话已变化，请在插件中重新绑定。",
        };
      await this.call(
        ["terminal", "read", "--terminal", project.terminalHandle, "--screen"],
        project.workspacePath,
      );
    } catch {
      return { status: "blocked", error: "无法确认负责人会话，未发送。" };
    }
    try {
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
