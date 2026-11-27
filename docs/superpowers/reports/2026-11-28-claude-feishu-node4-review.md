# Claude 飞书私聊路由节点 4 独立审查

## 范围与方法

审查 `e48c249..855a67a`（`56e94e6` 接入托管私聊路由，`855a67a` 经产品入口证明）。所有用例走真实 `activatePlugin` 入口（源码与 `CINGCING_CLAUDE_TEST_ENTRY=dist/cingcing/main.mjs` 打包入口各跑一遍），使用本机 Claude Code 2.1.81、回环模型夹具与飞书 SDK 替身，不触真实模型、飞书或生产写入。反例套件 `test/claude-routing-review.test.mjs` 与夹具 `test/fixtures/claude-crash-worker.mjs` 已提交为 `0b6ee44`，15 个用例约 35 秒：9 个 `REVIEW-FACT` 在 855a67a 上通过，即缺陷已复现；6 个 todo 的 `desired` 用例写明上线期望，去掉 todo 标志后必须通过。

复跑：`node --test --test-force-exit test/claude-routing-review.test.mjs`。基线：既有回归 703/703，入口用例 3/3（源码与打包），`claude-managed` 9/9，打包通过。

## 入口核对

- Claude 选择文件只在 `composePlugin` 的 `!atomic` 分支读取（`src/main.mjs:583-607`），先于 Runtime 构造。现网组合走 `createAtomicPlugin`，没有任何 Claude 路由通道；打包入口 `owner-pilot-entry.mjs`、`bundle-owner-pair.mjs` 同样没有。因此 855a67a 原样上线对现网零影响，同时也不可达：B1 已确认是节点 5 阻断。
- 不存在可验证的“同库单项目”原子接线路径：唯一能组合路由的入口是非原子的 `activatePlugin`。
- 选择文件只校验 JSON 形状（`src/main.mjs:230-253`），不 stat 模式或 owner：0666 的文件照常组合路由（S3 已复现；owner 未核对是代码事实，本机未换用户复现）。状态目录 0700 是唯一保护。

## 复现的缺陷

S4（最高）：普通停用后重新启用，owner 新消息被永久吞掉。`retire()` 撤销渠道并把项目会话唯一的 enrollment 标为 `revoked`；重新启用并重载后，新消息先被 `claimClaudeSource` 持久登记，再投给同一个确定性 approval 的 enrollment，`#enroll` 以 `authorization_revoked` 拒绝，`receive()` 返回 `{status:"ignored"}`。无回复、不走普通路径、无反馈，每次激活都如此，claim 列表只增不减。S1/S1b 重载后的新消息同样落入此路径。

S1/S1b：`--version` 与 open 尚在挂起时停用项目，owner 文本得到 `session_conflict`；`cleanup()` 因 `pendingOpen` 返回 orphaned，launch 记为 `orphaned/close_unconfirmed`，工作区预留保留。迟到的子进程在登记前就被注册表杀死，所以没有进程行也没有退出回执；S1 中要到下一次优雅关闭才结算为 `stopped`，S1b 在挂起期间重载则预留跨激活保留，宿主只在 stderr 看到“后台关闭未全部完成”。期间重送为 `ignored`/`duplicate`，新消息无服务。

S2：worker 带 in-flight 轮次被 SIGKILL，测试确认 CLI 写者已退出后同目录重启：launch 仍 `active`，turn 仍 `submitting`，进程行无退出回执，预留保留。重送正确判为 `duplicate`；新消息 `workspace_busy`，无 owner 反馈，worker 全程 `ready`，没有任何启动或准入时的对账。附带现象：被孤儿化的 CLI 的 HOME 目录 `cingcing-claude-owned-*` 无人清理。

错误选择：一个 binding 不匹配、重复项目或 profile 多字段都让整次激活失败，p 与无关项目 q 均为 0 连接，worker 锁已释放；修正文件后可干净恢复，被拒绝的选择不会打开账本。

已验证正确：非 owner、群聊与跨项目私聊不被 claim；owner 文本绑定到 owner 的会话与应用；发送已提交但回执丢失记为 `uncertain`，重送不再发送。

## 部署与回退影响范围

- 选择在激活时读取，`claudeRouting` 选项只在内存：启用、停用、重新启用都要重载 worker，“opt-in”不等于无重载。
- 现网 atomic 组合不组合路由，上线 855a67a 本身不需要也不获得重载；节点 5 接通后才存在影响。
- 错误选择文件的最大爆炸半径是整个 worker：为一个项目写错一行会让全部项目失去服务，回退只能修正或删除文件后重载。
- 账本 `managed-claude.sqlite` 按状态目录持久：被 claim 但从未服务的来源永久留在 claim 表；enrollment 的 revoked 是单向的；崩溃后 active launch 与预留会阻塞该项目私聊直到手工修账。回退删除选择文件不清理这些状态，再次启用时若曾停用过即命中 S4。
- 除关闭时的 stderr 外没有任何症状暴露给 owner 或宿主状态。

## 修订验收

修复提交后用同一组 A/B 复验：新代新输入得到回执；旧代旧输入仍判 `duplicate`；错误配置下未选项目正常回复；异常退出仅在确认原写者退出后释放，旧 claim 与未知 turn 保留。节点 3 在 `shuli/claude-feishu-product` 的增量待最终再看。
