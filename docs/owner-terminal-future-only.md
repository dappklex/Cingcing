# 默认负责人仅接收切换后的新输入

本切片基线为 `0f1cf57`。实现复用 Runtime 的原入站事务、NativeSessionAdapter 的原线程核验和 OrcaAdapter 的原终端提交回执。代码有可在临时 Store 上使用的内部操作；没有挂接生产面板、CLI 或远程操作。历史状态的冻结属于第一阶段的实际副作用，本次只在临时目录中执行。

## 两阶段操作

1. **先准备，再出现新 PTY。** 受信组装创建 `createOwnerTerminalHandoff({runtime,tracker,projectId,chatId,acquire})`。调用 `prepare()` 时，默认负责人仍绑定原终端。复用结构化目标的只读校验，核对原终端已退役、唯一 chat、原生 providerKey/providerId、工作区、宿主实例、pane 和 chat fence。没有在途 sending 的 owner delivery 时，在 Runtime 串行队列内用一次 Store 事务保存 prepared 记录及原绑定版本。返回的 id 可供对账。普通重绑不再适用于该项目。已有旧终端自动恢复路径在准备和最终提交边界都检查该记录。
2. **取得排他交接证据。** 仅在原 writer 已退出、只存在指定的新 writer、且可信来源仍可在旧 writer 复活或新 writer 换代前撤销许可时继续。内部 `acquire(original,successor)` 由拥有双方身份和生命周期的组装提供；其结果只承担同步核验。原 chat、fence、pane、宿主实例、工作区、原 providerId 和旧终端 incarnation 都要匹配。Core 数据、调用方填写的 PID/布尔值或单独的 NOTE_EXIT 不会创建此能力。产线对当前 orca-provider-exec 下的原 writer 没有已核实的此类生产者。当前不应在生产执行准备或切换。
3. **只切换默认 owner。** `activate(expectedHandle)` 定向列举原工作区，复用 `native.locate` 双读原线程完整锚点（含 transcriptPath），再核实精确新 handle、pane、PTY、incarnation、本机、可写与 connected 状态。有竞争聊天、多个可写目标、其他工作区、fork、代次变化时拒绝。前置检查通过后一个事务同时更新默认 terminalHandle、bindingRevision、原 owner 的 nativeSessions 及 active 记录。此操作不调用普通 rebind 的 bootstrap、批量重排或 flush。切换成功还需要活的独占许可；单独看到磁盘 phase=active 不能证明可发送。
4. **提交新的普通文本。** Runtime 在 incoming 首次异步等待前捕获当时的交接阶段和本次进程的许可代次。只有在切换已完成且确认代次一直有效时，刚接收的普通飞书文本才被标记为可投递。提交前重新查验目标；实际终端 sender 在读屏后、CLI send 前再检查本条 sending 记录、目标、正文、来源和排他许可。保留原宿主 requestId 及 input_accepted/turn_started 阶段。只有 accepted 布尔而无相关请求/阶段，或发送后丢失结果时记 uncertain。本操作不把未知记录放回队列。两个来源不同的时刻——入站到达和事务写盘——分别处理，因此切换前到达、切换后才写盘也会保留。

原 queued/blocked/uncertain 历史 owner 行保持逐字段不变。首次准备和每次延期后的新输入保留原 Feishu ID 和 durable delivery ID；等待原因有 transfer_pending、writer_unverified、ineligible_input。准备/无许可期间接收的行可在 `inspectOwnerTerminalHandoff(store.snapshot(),projectId)` 输出中按 id、admission、status、固定原因与已知 requestId 核对；此检查不提交工作。未登记项目走原有路径。首版交接范围仅为默认 owner 的新普通输入，bootstrap、自动 followup、默认 owner 原生命令/原生回答不作为未来普通输入投递，其他目标继续用各自的绑定。保护记录有单向状态约束，不能靠删除记录、降级二进制或手改文件解除历史保护。

## 中断、响应丢失及恢复原聊天

- 准备写入失败时先读原 Store。没有已发布记录才能视为未准备；存在 prepared 时用原 id 核对待办。新运行实例的受信组装可显式 `resumePrepared(id)`，再以同一原负责人和完整的 writer 证据尝试激活。若现场不具备证据，保持待核对状态，直接在原 chat 继续人工工作。
- 已发布 active 但响应丢失，或插件重启时，不从磁盘生成 writer 许可。先核对确切 id、目标代次和各 delivery。只有同一宿主、同一新 PTY incarnation、同一线程和新的排他证据均有效时，才可显式 `requalifyActive(id)`。它给后续新入站使用新许可代次，不接管先前代次的队列。已发送请求的原回执保留。发生写入后失联时沿用 Core 的 sending → uncertain 恢复，不重投。
- 同线程终端接管本身与插件收到消息是两个操作。等原活动回合自然结束、待答请求及自动唤醒清理完毕；若业务必须立即交接，需单独确认中断原回合。保存原线程和工作区的恢复检查点，并保留所有原回执。先证实旧 writer 释放且没有重新启动它的入口，再由操作者在同一账户、同一 Codex home、同一工作区的实际 Orca 终端用 `codex resume <原 providerId>` 恢复。普通“Resume in New Terminal”可能 fork。不要在活动 writer 旁直接启动另一个同线程进程。
- 失败时，若原 writer 仍然是唯一写者，可留在原聊天。若已经创建新 writer，先停止该精确实例并证实它和相关物理工作结束，再从已有历史恢复原 chat，复核原 providerId/worktree，避免两端同时写。保留本操作的持久保护与新收件账目；恢复在人机聊天中工作与解除 Cingcing 投递保护是不同的决定。当前操作没有绕过宿主所有权未知而重新启用旧路径的接口。
- 本轮没有对真实会话使用 NOTE_EXIT。测试先持有由唯一模拟监督者创建的原 ChildProcess，开进程时经 IPC 绑定随机 nonce、pid、chat/pane/fence、worktree、providerId 和原 incarnation，等待其原 exit **及** close 后才创建并核实新 writer。测试也实际启动一个替代 writer，在启动之前撤销本代许可。因此只能证明受控监督者内的单写者与撤销行为；它不能证明线上宿主不会稍后重启另一名 writer。

## 验证

```sh
node --test --test-concurrency=1 test/owner-terminal-handoff.test.mjs test/orca.test.mjs test/native.test.mjs test/authority-tracker.test.mjs test/core.test.mjs test/runtime.test.mjs
```

483/483 通过，其中 15 项为本次交接场景。测试使用临时真实磁盘 Store、原 Tracker、现有 Native/OrcaAdapter 及受控 Node 子进程；普通新输入由模拟 PTY 接收并返回同一原请求的 turn_started 回执，未启动真实 Codex 或访问飞书。覆盖历史三种状态、两阶段重启、丢失提交响应、重复输入、缺回执、不同 provider/worktree、多个终端、仍有 chat、拒绝不可写和错误 incarnation、读屏期间原 writer 复活以及入站/提交交错。首次进程夹具主动断 IPC 时未观察到 child close，测试运行被终止；修正为让原子进程自行退出并等 exit/close 双回执，未放宽生产条件。[实现](../src/owner-terminal-handoff.mjs) · [持久状态](../src/owner-terminal-handoff-state.mjs) · [离线用例](../test/owner-terminal-handoff.test.mjs)

通过真实隔离 Orca 桌面和受控 provider 的复验表明：关闭原聊天并观察原进程退出之后，另一条宿主输入路径仍可在同一 thread 启动新 writer，与继任 PTY 重叠。[实验次序、可行试运行和宿主依赖](superpowers/reports/2026-11-22-structured-writer-release.md)

## 原会话迁移与回退的只读预检（2026-11-26）

在本机运行 `orca --version` 得到 1.4.267，`orca agent-context --json` 列出 413 项命令。在临时目录运行 `orca plugin types "$dir"`，可在生成的 `.orca/types/orca-host/index.d.ts` 核对公开的 `agent.resume` 契约。它接收 workspaceId、agent、sessionId，返回 terminalId 和 started。检查已有运行终端发生在启动时；接口没有提供覆盖原 structured chat 后续唤醒、发送和恢复的可撤销 writer 代次。现有受信交接模块仍缺少这个现场证据。历史隔离宿主的重叠实验见上节；本次未取得该次临时日志，也未在生产重演。

**独立验收。** 以下命令以仓库为当前目录，需要提供支持 SQLite authorizer 的 Node。本次使用 25.2.1。第一条完全使用临时夹具。第二条接受同一停写检查点的 Core v1 和 SQLite v5/v6 独立副本的规范绝对路径，沿用既有文件、行数和 schema 限制；须从备份记录核对这两个文件的来源。使用原项目 ID 和准确 channel，原会话为 `private:<chatId>` 或 `group:<chatId>`；独立试跑使用该批准原有的 `owner-pilot:…`。

```sh
node --test test/managed-migration-preflight.test.mjs test/owner-terminal-handoff.test.mjs
node scripts/preflight-owner-session.mjs "$CORE_COPY" "$SQLITE_COPY" "$PROJECT_ID" "$CHANNEL_ID"
```

退出码 2 表示已完成读取、原会话接管仍被阻止。1 表示未能生成判断。报告中的 ownerBindingDigest 是当前副本里项目、终端、绑定版本及完整原生锚点的摘要；缺失或不一致时为 null。相同摘要只支持在两个检查点间核对这组字段。phase 取自持久记录，不证明任何活 writer。ledger 可单独显示通过或阻塞；查看原始映射需用内部 readManagedMigrationPreflight。检查器不发送消息，也不恢复数据库。

| 副本状态 | 回退时应保留或核对的项目 |
| --- | --- |
| unprepared | 保留原绑定、原历史和待核回执。没有切换动作需要撤销。 |
| prepared | 留存交接记录和原绑定，按原 id 对账。 |
| active | 保留当前绑定与两代收件。先证实精确继任 writer 及物理工作已停止、无法再次启动，再核实原工作区、账户与 providerId 的唯一写者。 |
| unknown | 核实检查点及交接记录。 |

本次只读复核了 R5 已封存的 postpilot-backup。原业务 channel 和独立试跑 channel 的默认 owner 绑定摘要相同，均为 unprepared。原业务范围报告未决任务、回执与来源映射；独立试跑范围报告未决 activation、任务及缺少 turn 映射。两份结果均为 blocked。这个历史检查点无法证明当前 R7 的进程状态。新独立会话的认证、收发或结清均只能验收其自身；同线程接管还需要现场独占交接。普通插件版本回退请使用对应发布包的 seal-rollback 和 reconcile 流程，保留当前账本与历史回执。
