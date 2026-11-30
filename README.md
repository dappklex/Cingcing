# Cingcing

让 Orca 中的项目负责人通过飞书与你沟通、请求决策并主动跟进。每个项目绑定独立应用机器人和明确的核心 worktree 终端负责人，支持 Codex 与 Claude Code；通过 `/sessions` 可切换同项目与子 worktree 的 Codex、Claude Code、Pi 终端。

**公开开发预览，版本 0.1.0。** 已验证环境为 **macOS + Orca 1.4.255 + Node.js 22+**。manifest 声明最低 Orca 1.4.248，但最低版本及其他系统的完整行为没有同等验证保证。原生问题/最终回复同步依赖 Orca 安装包内的非稳定接口，宿主升级可能使它降级。请先用非关键项目验证。

## 从源码安装

在你已取得并审阅的本地源码目录执行：

```sh
node scripts/install.mjs --dry-run
node scripts/install.mjs --prepare-only
node scripts/install.mjs
# 等价入口：npm run install:plugin 或 sh ./install.sh
```

需要 Node.js 22+、npm 和运行中的支持版本 Orca。安装器先检查版本，再依次安装锁定依赖、检查、测试、构建和验证，最后安装到 **local** 环境。首次安装可能以退出码 **3** 请求人工批准；审阅权限和来源后，用 `node scripts/install.mjs --approve '<fingerprint>'` 显式传入平台给出的指纹。安装器不会自动批准。

安装前先在 Orca 停用/卸载 Cingcing 开发加载实例，保留状态。构建暂存于 `dist/install/cingcing`，不会写入开发 watch 常用的 `dist/cingcing`。当前仓库根目录不含已编译入口，**不支持直接按 GitHub 仓库地址安装**。完整流程见 [安装指南](docs/install.md)。

## 开始使用

1. 在 Orca 核心 worktree 启动 Codex 或 Claude Code 终端，打开「项目负责人」面板并选择「接入项目」。
2. 明确选择工作区与负责人，创建飞书应用机器人或接入已有应用，绑定该应用下你自己的 open_id。
3. 确认权限、长连接消息事件与卡片回调均已发布。收到机器人报到后，在飞书发送文字，回桌面确认任务抵达原会话。
4. 发送 `/sessions` 选择其他终端，`/owner` 返回核心负责人。使用 `/clear` 或 `/new` 清空当前对象上下文，飞书历史保留。

已支持 owner 私信、白名单群聊中 owner 的 @ 指令、决策卡片、Codex 原生异步提问、可确认对应交付的最终文字补转，以及 Agent 主动上传图片/文件、发布飞书云文档。普通 Markdown 聊天会整理成适合手机阅读的文字；报告可通过项目级文档策略发布云文档，聊天只发标题与链接。普通进展遵守独立检查/汇报/催办间隔、免打扰和暂停设置；不设每日消息条数上限。

当前不提供远程宿主、结构化 Chat 会话、入站富媒体执行或多人授权。工具执行授权仍在桌面处理。云文档通过 `publish-document` 操作发布，已有应用须先批准并发布相应文档权限；源码测试不代表实际租户权限和 owner 访问已验证。详见[使用指南](docs/usage.md)。原生最终文字轮询可能错过快速开始下一轮前的结果，负责人仍应显式使用 `send` 回复；飞书历史收件补取是管理员显式操作，不会自动执行。

## 文档

- [安装、升级、卸载与备份](docs/install.md)
- [飞书应用、权限与 owner 隔离](docs/feishu-setup.md)
- [会话路由、主动跟进和 JSON CLI](docs/usage.md)
- [回执含义与故障排查](docs/troubleshooting.md)
- [架构与信任边界](docs/architecture.md)
- [贡献指南](CONTRIBUTING.md)、[安全问题](SECURITY.md)、[发布检查](docs/releasing.md)

## 本地开发预览

```sh
npm ci
npm run check
npm test
npm run demo
```

打开 `http://127.0.0.1:4173` 查看示例面板，不连接真实飞书或 Orca。截图示例为 [桌面](docs/images/desktop-demo.png) / [手机](docs/images/mobile-demo.png)。

MIT 许可，见 [LICENSE](LICENSE)。公开构建只包含文档白名单；这不代表源码目录和 Git 历史已经完成隐私清理。公开仓库发布前必须完成 [发布检查](docs/releasing.md) 中的审计阻断项。
