# 结构化负责人收件适配与终端交接

基线 `422a642`，核对安装版 Orca 1.4.267。当前可在原结构化聊天中继续工作。产品可独立读取具体提交的证据；公开插件 API/CLI 的写入能力尚不能支撑这个聊天作为生产自动收件端。本次实现为默认只读的内部适配器，生产绑定未变。

## 写入口和实际回执

- 安装版 `orca agent-context --json` 列出的相关输入命令是 `terminal send` 和 `orchestration send`。后者能向精确的 Orca chat 投递编排邮件，其收件箱回执不能证明业务文本进入 Codex。生成的 `orca-host/index.d.ts` 提供 `terminal.sendText({terminalId,text,enter?})`，没有既有 chat 的等价发送方法。`agent.resume` 尝试在终端恢复历史，不向当前聊天提交新输入。
- 安装包客户端内部 RPC `agentSession.send` 有 sessionId、clientOperationId、expectedRuntimeFence、payloadFingerprint 和 user message body。宿主按执行方法、sessionId 和规范化正文计算指纹；本适配只覆盖无选项的单文本块。生成 SDK 的内部路由不能据此视作稳定的插件写 API。生产入口没有引入内部 write、shell/PTY 伪装、编排邮件回退或环境开关。
- 安装版 `agentSession.sendRecorded` 的处理函数将 waiting、withdrawn、accepted、rejected、unknown 全部归为 true，refused、absent、unreadable 全部归为 false。它只返回 recorded；不能用 true 升级 delivery，也不能依据 false 再发。
- 相比之下，定向只读 `agentSession.history` 返回 `providerSession`、`page.sessionId`、`page.fence` 及 `page.submissions`。现场仅提取元数据，一次 tail 读取就有实际 accepted 行，包含 clientMessageId、payloadFingerprint、fence、dispatchState、providerItemId、handoverRecorded 和 handedOverAt。未制造该提交，也未将其关联到 Cingcing 的任何 delivery。已核对安装包 `pr-watch-storage-1tXV7Ka6.js` 的规范化/哈希、`structured-agent-session-host-assembly-DPWDaWwt.js` 的原操作 ID/正文指纹，以及静态 `structured-agent-session-send-recorded-params.js` 和 `structured-agent-session-send-turn.js`。宿主自身还按独立的 turn 证据关联回答；接受输入不等于解决任务。

## 已实现的边界

`createOwnerChatIntake({store,tracker,projectId,sessionId})` 使用真实同一 Store 的原 AuthorityTracker。复用 NativeSessionAdapter 的安装版读取器和 sameSessionAnchor；只读核验原 owner 锚点、旧终端的精确退役 incarnation、本机工作区、唯一 Codex chat、pane、宿主实例、原生 provider key/id 和当前 fence。候选包含独立的 structured-owner 目标类型。旧终端名作为来源元数据保留；chat ID 有自己的字段。默认构造不会产生可写端口。[适配器](../src/owner-chat-intake.mjs)

未挂载的原 intake 事务接口 `stageNew(draft,delivery)` 只允许受信调用者传入刚生成的默认负责人 delivery。本切片限定原 owner 的 p2p、规范 Feishu text、已保存的原锚点和 64 KiB 以内的现有 delivery.text。显式其他目标、既有 source/event/delivery、项目封锁、活动 managed route、缺少 writer 都拒绝。真实 Feishu 源、原 Runtime 写入/路由守卫及用户对迁移的同意仍由将来的集成负责；单凭一个形似 Feishu 的 JS 对象不能证明这些条件。

离线测试通过构造时的 `fixturePost` 观察提交。stage 将同一 delivery 的发送声明、稳定 clientOperationId、指纹和目标同时写入原 Store 事务；仅原进程的 opaque ticket 可提交。提交前复验事务已发布的原行、绑定、宿主当前状态和原 proof。并发重复 join 同一个决定；未提交的回滚票据无法使用。fixturePost 的返回值不授予成功。原操作超时、响应丢失、读失败或模糊证据记 uncertain，同一 ticket 和同一来源均不能重投；10 秒是模拟写端的决定期限，计时结束不证明物理传输结束。可证实尚未进入写端的拒绝，在原 delivery 保存 cancelled，以免旧终端 rebind 重排 blocked 工作。

只读核对要求原 session、fence、操作 ID 和正文指纹均匹配且行唯一。host_queued 是宿主 recorded pending 且尚无 handedOverAt 的证据。input_accepted 还要求 accepted、已 handover、非空 providerItemId 及结算时间；保存该次回执。缺行、缺字段、冲突及仅有 recorded 布尔值均不能升级。`readReceipt(deliveryId)` 可在重开 Store 后作独立只读核对，保留原状态，不能取得发送票据。tail 的有界窗口可能找不到较早的提交，结果为 uncertain。当前实现没有上线定时扫描、迁移命令、面板写入口或历史队列接管。

## 负责人可选择的终端交接

1. **保留原线程时先等自然空闲**。检查当前聊天工作状态、待答审批、host queue、未完成回合及可能唤醒该协调者的原任务。无需为了查证而中断活动回合。若必须立刻交接，先获得用户对中断该回合的明确确认，记录原回执/结果不明项，等待停止完成；已中断的外部操作要按原 receipt 对账。
2. **辨别复制与接管**。本机 tab 菜单文案可见 “Continue with Terminal Agent” / “Resume in New Terminal”。安装版 renderer `focused-pane-rim-flash-CN_P-DJw.js` 的新 CLI 路径使用 fork，主程序 `agent-resume-argv-GSerQk45.js` 将 Codex 映射为 `codex fork <id>`，而原线程恢复映射为 `codex resume <id>`。因此新终端里有相同历史不足以证明是原线程。若用户愿意改为独立副本，可在不打断原聊天的情况下评估该选项；须在副本创建后核实其新 thread ID 并明确批准这个不同目标。
3. **同一 thread 的实际顺序**。先约定控制窗口、保存原项目和原生锚点及 delivery 状态。由负责人在 Orca 正常停止/退出原结构化会话的 writer，核实没有活动 turn、待发送输入或可重新启动该 writer 的任务。仅关闭视图、看到 done 或失去焦点都不能确认释放。在同一账户、同一 Codex home、同一主工作区打开 Orca 可见的新终端，用宿主支持的同 session 恢复或在该终端执行 `codex resume <原 providerId>`。只在已确认原 writer 释放后才执行；若宿主提示 ownership conflict/unknown，保留原聊天并停止接管。Orca 的普通 Resume、Stop and close 或 CLI 方式均未在现场操作，本轮不保证特定会话可无损关闭再打开；交接前必须具备原历史仍可恢复的证据。
4. 核对新终端为本机、可写、精确项目工作区和 Codex harness；用已有 `NativeSessionAdapter.locate` 两次验证完整原生锚点并要求唯一匹配。核对原线程 ID、transcriptPath 及进程 incarnation，再采用真实的新 terminal handle。原孤儿 handle 当前不可写。若不能通过，停止新终端的 writer，确认释放后回到原聊天/已有历史，复查 providerSession.id 再继续；不重新发旧输入。新终端尚未创建时没有可指定的确切替换 handle。
5. **仅迁移未来输入的约束**。现有 `Runtime.recoverNativeBinding` 对获证未提交的旧记录可以恢复并重排；常规面板 `rebind` 会清除旧锚点、重排部分 blocked、执行 bootstrap 并 flush。若需严格保留所有旧投递，不能以“点一下 rebind”承诺只迁移未来消息。先在隔离状态副本核对待办、阻塞及 bootstrap；需要时先交付受控的 future-only 切换入口再交接。确认内容应限定默认 owner、具体工作区、已验证的新 handle/聊天及原线程、仅新输入，以及旧回执保留策略。当前最快的零变更方案仍是直接使用已验证原聊天。

## 离线验收

Node 串行运行 `test/owner-chat-intake.test.mjs`、`test/authority-tracker.test.mjs`、`test/native.test.mjs`、`test/orca.test.mjs` 共 **99/99** 通过，其中新适配 25 项。使用临时磁盘 Store、真实 Tracker、受控宿主读取和模拟写端。覆盖同一新消息仅一次、并发重复、丢回执与重开、宿主 pending 到 exact accepted、旧队列、跨作用域、fence/线程变化、歧义、Owner ABA、Store 身份错配、事务回滚、写端不返回和最终检查期间关闭。

开发中先复现缺适配模块，随后修正了提交前拒绝分类、回执未保存、旧草稿别名及最终检查顺序。最初无超时的模拟写端测试由审查者中止，不能作为通过记录；加入有限期限后该用例通过。只读现场核对没有触发真实聊天发送、试探重发、改绑、停止会话或启动模型。产品启用仍缺公开定向业务写接口和在原 Runtime 入口独占新投递的集成。
