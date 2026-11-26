# 发布检查

本文是发布前检查清单，不会自动创建 GitHub 仓库、推送代码、发布 Release 或启用插件。当前为 0.1.0 开发预览；完成构建并不代表可以公开整份仓库。

## 当前阻断项

- [x] 写入 live token 前检查 `.cingcing/connection.json` 是否已被 Git 索引跟踪；若已跟踪必须拒绝写入，不能仅依赖 Git exclude。补充回归用例：先索引一个占位连接文件，再初始化，验证被拒绝且文件没有写入真实令牌。
- [x] 撤销群授权后，绑定 owner 点击旧群卡片也不能继续执行：从 `allowedChatIds` 移除群后，普通决策卡片与原生问题卡片都必须按当前白名单重新校验，且不入队任何工作。两类卡片均需有撤权后的回归覆盖。
- [ ] 修复并验收“下一轮快速开始导致上一轮原生最终回复丢失”的缺口：回归覆盖上一轮结束后立即启动下一轮，确认最终回复仍能关联原交付、正确补转且不串轮或重复。仅记录该限制或要求负责人手动 `send` 不算完成此阻断项。
- [ ] 审计并清理源码中的真实账号标识、路径、授权 URL、Secret、能力令牌和私人会话内容。
- [ ] **独立审计完整 Git 历史**（含已删除文件、截图、分支和标签）；内部验收记录、设计/计划及私人资料须先处理，再决定公开哪些内容。构建排除内部 docs 不等于 Git 隐私清理。
- [ ] 审查 docs/images 两张截图的内容和元数据，确认可公开；重新生成示例图不能自动清除旧历史。
- [ ] 云文档 publisher、聊天 formatter、runtime/CLI 已接通并有本地回归覆盖；发布前仍需审计文档权限，并在实际租户验证 owner 能打开返回的云文档、聊天仅发标题与链接、纯文本降级说明及部分创建失败不重试。源码测试不能替代该在线验收。
- [ ] 确认仓库的私密安全报告入口或其他实际联系渠道，更新安全说明。

上述两项代码与临时数据回归已完成并合并；凭证检查不锁定其他进程的并发强制暂存，真实租户卡片交互与手机呈现仍应按下方验收。

## 验证与打包

- [ ] 对齐 `package.json`、锁文件中的包版本与 `orca-plugin.json`；构建从 manifest 派生输出包版本，源码 package 不一致时直接失败。
- [ ] 在干净检出中运行 `npm ci`、`npm run check`、`npm test`。面板变化按需运行 UI 测试，审阅生成的截图。
- [ ] 用独立目录构建并审查包内容。只允许 README、LICENSE、运行文件、公开指南和指定演示图片；确认复用旧输出时也没有内部报告、计划或凭证。
- [ ] 执行 `node scripts/install.mjs --dry-run`，再在明确的测试宿主执行 `--prepare-only`，检查验证结果；真实安装与人工授权由发布负责人单独安排。
- [ ] 验证首次安装退出 3 后仍需要人工提供指纹；确认 local 路由、升级、卸载、状态保留与开发实例冲突提示。
- [ ] 在声明支持的系统/Orca 版本复核文本、卡片、会话切换、附件、恢复、独立跟进与免打扰。当前已验证基线为 macOS + Orca 1.4.255；最低 1.4.248 不等于完整验证。
- [ ] 复核内部原生接口降级与最终回复轮询局限；收件恢复仍是管理员显式操作，不可写成自动保证。

## 公开说明与资产

仓库根目录是源码布局，manifest 入口需编译后才存在。当前只承诺从本地源码运行安装器；没有发布可安装资产前，不宣传 GitHub URL 直接安装，也不放占位下载地址冒充正式入口。

发布说明应写清开发预览、确切测试环境、权限与数据位置、已知限制、升级步骤和回退/备份方式。未来如发布编译资产，需提供可核对版本与完整性信息，并单独验证其安装流程。所有检查完成后仍须由维护者明确决定公开范围和发布时点。

### 独立飞书 worker 的离线包检查

独立临时输出应包含 `main.mjs`、`context-worker.mjs` 和 `feishu-ws-worker.mjs`。main/WS 的 ESM 目标保持 node22，context-worker 保持 node24；包内不依赖源码检出的 node_modules。构建会核对 main 包含未启用的 adapter，并用 WS metafile 限制项目依赖仅为 worker/parser，SDK 自身 WS discovery HTTP 代码不在父侧模块排除规则之列。公开 docs 白名单不变，不打包内部规格、计划或报告。

指定输出的离线验收命令：

```sh
node --test --test-concurrency=1 test/feishu-isolated-build.test.mjs
node --test --test-concurrency=1 test/bundle.test.mjs test/managed-executor-build.test.mjs
```

新 smoke 只在自己的临时输出运行，使用固定假 SDK 与真实 Worker，核对异步 handler 完成后才返回 IPC credit，以及实际 exit 和 terminate 完成证据。它不调用默认插件入口，不提供启用选择，也不能证明真实 loader/Owner 或业务持久性。打包成功不授权安装、reload 或激活；这些仍需另行审查，当前默认保持 legacy。

## 子 Agent 告警回退

回退发布包时，在停用当前候选前执行 `node scripts/stage-owner-pilot.mjs verify-rollback-state /absolute/release-dir`。该命令读取发布清单、当前 Core 和配对回退入口。失败时保持当前插件运行，换用兼容的配对回退包并重跑。正式交接仍走 `seal-rollback` 和 `reconcile`，沿用原 Core 与 SQLite 账本。另见[子 Agent 告警回退检查](agent-disconnect-01.md#回退前检查)。
