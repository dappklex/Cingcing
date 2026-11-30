# Cingcing 项目约定

## 开发执行器

后续开发、修复、测试和代码审查使用 Claude Code。通过 Orca 派工时显式指定 `--agent claude`，使用用户配置的模型。Claude Code 暂不可用时，保留任务并报告原因，避免自动回落到 Codex 消耗用户额度。

开发执行器与产品支持的 harness 分别配置。可以用 Claude Code 开发和离线验证 Codex、Claude Code、Pi 的产品适配。涉及真实 Codex 模型提交时，按用户当前的额度安排和对应试验授权执行。

## Browser operations

Use the Ego Lite CLI (`ego-browser`) for all Codex browser operations. Read the `ego-browser` skill and run `ego-browser skill` before operating a browser. Use the existing browser profile appropriate to the task. If the CLI cannot perform a required browser action, report the specific blocker and ask before switching browser tools.
