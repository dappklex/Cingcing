# CONVERSATION-01 P0 大 Prompt 替换闭环计划

**目标**：让同一已授权的新受众经原始飞书入口连续完成两个结构化 Codex 回合。第一轮的初始化契约只装一次，第二轮只携带当前消息与受控引用；两个终态均通过原发送目标及持久回执逐条核对。

**检查点**：以已提交的 Root `f0b13d8` 核对原始链路。其祖先包含 Main/facade `c67c8fe` + `10bef9e`、C2 校验 `68a8af3`、双端来源 `554d56e` + `f0b13d8`。核对期间 Root 确认 `578f658` 已合入认证消费端和原五分钟截止修复，`e7e42bc` 已合入经审查的 C2 canonical kernel（原 `387b329`）。认证报告的 190/190、早期失败及单例复测均为各自历史证据；Root 另报最终定向 45/45，C2 相关回归仍在进行。Root 已审定计划，并批准本专用 worktree 在 `e7e42bc` 上独立完成发送前切片。本切片从原入站验证到两个持久 canonical outbox。C2 IPC 和实际发送继续独立评审。受控本机 loopback MCP 夹具可用于离线验证。

## 原始链路与接缝

| 接缝 | 已有边界及待闭合项 |
| --- | --- |
| 飞书 → Main → Runtime → 持久入站 | `src/main.mjs` 的 `claimAtomicManagedComposition({runtime,store,service})` 用原 Core Store、Owner、domain、Tracker、ContextProcess 完成 `attachAuthority` 和 `claimRoute`。`src/managed-runtime-route.mjs` 的 `createManagedRuntimeRoute` / `activate` 已实现，Main 的 `startAtomicManagedFixturePilot` 先通过同一个 route 的 `reserve()` 装同步 fence 并经原 Store 发布拒绝 legacy 的受众意向。仅在收到原事务确认后发送认证声明，再等原声明 ACK 后调用 `activate()`。已发布受众在声明失败及重启后继续拒绝 legacy。沿用原 isolated 注册回调及 WS attempt、actor、应用和群授权校验。激活先装同栈排他 fence，再核对 Core/SQLite fresh、无 legacy 在途工作，走原 fork 的 `inspect → enrollFresh → dispatchPilot`。Core 先写精确外部 `sourceKey` 和摘要，再持久化原 dispatch 回执；查询只用于原来源对账。已圈定新受众在激活中、拒绝、撤权、容量耗尽及重启后均维持拒绝下沉的约束。普通文本保留原空白；当前 pilot 只接受同一 fresh 受众的两条顶层文本，命令、图片、回复/线程输入留在其受控拒绝路径。 |
| 原 A2 → 私有认证 → 原 provider thread | Main 用同一个 A2 attachment 构造 `createManagedInteractiveAuthSource`，由 `claimContextInteractiveAuthService(originalService).declare(source)` 在原 fork 收到关联 ACK 后再允许 route 激活。入口要求原 Runtime、原 Store/service facade、原 relay/attachment 和固定离线 app-server 路径及 SHA-256；Worker 在运行前重新验证 executable。普通启动没有认证声明。复用原注册 entry、launchId、registry、scope token 及 15 分钟租约、原五分钟认证截止。一次账户核验和 challenge，固定同进程 config/requirements、登录后账户/策略复查及精确两工具 inventory 全部满足后才可 `thread/start`。challenge 回调的原始 void 完成仅结清本地工作，账户与线程资格另据实际证据。生产边界仍缺经批准的操作者、精确 account predicate（email、planType、显式 workspaceName 或 null）、模型/费用授权和已验证的固定启动环境。 |
| 同一 thread → 增量上下文 → canonical outbox | `managed-conversation-executor` 已串起 `prepareTurn → markSubmitting → submit` 及匹配 provider turn ID 的 accepted/terminal。短契约以 `thread/start.developerInstructions` 安装并记对应 session/generation/contractVersion 的确认；两轮复用同一个认证进程、handle、thread，第二轮无新认证或开线程。实际 `buildInput` 是一个 `{current:{messageId,seq,body},references}` 文本封套，pilot 的 references 为空。历史正文只经 scoped、分页有预算的 `conversation_read` 和精确引用的 `message_get` 读取，并作为非可信数据；准备游标与 provider 已接收游标分别核对。只有匹配的非空最终文本形成 canonical outbox。无需实现自动历史注入、第三种工具或通用 provider 迁移。 |
| Canonical outbox → 原 fork → 原飞书目标 → 持久 receipt | `claimContextManagedOutboundSource` 保留 parent 原 association/source/admission，child 的 `claimManagedPilotOutboundSource` 与 `claimManagedPilotOutboundKernel` 核对同一来源、dispatch、scope 和唯一 outbox。C2 IPC worker `ctx_3c6a56736535` 负责接通 `managed-outbound-v1` 的 `prepare / begin / complete / uncertain / lookup` 及 executor consumer。Main 待接的是经 Root 验收后的私有 parent 接口和原 REST 连接/凭证租约/WS attempt 的组合，以及从原已准入来源到其已完成 outbox 的一次性调度。现有 `createManagedOutboundSender` 在 `f0b13d8` 直接调用同进程 `ManagedOutboundStore` 原型方法，不能用远端 DTO 冒充该 Store；Root 评审 C2 时确认 parent sender 入口及调度接口。跨 fork 以 child 持久 `sending` 和原 begin 许可为发送前提；原 REST 请求结果以同一 outboxId、attemptId、targetDigest、receiptId 和 externalMessageId 完成，最终以 child 持久读回为准。只有原请求已取得的回执可补记，迟到回执不产生第二次发送。 |

## 本次发送前检查点

- `src/main.mjs` 仅增加内部 fixture 组合入口，原 `claimAtomicManagedComposition` 四方法及其身份校验沿用。等待 Store 发布、声明 ACK、ACK 丢失或身份失效时，选定受众的原始隔离入口拒绝 legacy。已发布意向跨重启保持这一限制。关闭同步撤销认证许可和入站，再分别等待原 fork 的物理关闭、原 route drain 和父 challenge 工作。
- `test/prompt-integration.test.mjs` 使用真实 Main、隔离 WS Worker、ContextWorker 和临时 Core/SQLite，使用固定模拟 app-server 和 scoped MCP，观察两个尚未发送的 outbox。通过原 WS 的 ACK 证明两条消息走正式入口，用 SQLite 只读查询核实 Core 来源、dispatch、turn、provider turn、outbox 及目标关联。测试还覆盖同一事件重复、第三条拒绝、未声明及伪造输入、声明 ACK 未知及迟到、原 facade ABA、原 attachment 退休、实际 worker 退出和仍被持有的父 challenge。
- 下一次接线须等 Root 审定现有 C2 的 parent 入口及生命周期。当前切片既无 sender/REST 发送，也无 `sending`、`sent` 或外部回执。后续仍用下表的完整验收条件。

## 两轮验收矩阵

| 场景 | 可证伪条件 |
| --- | --- |
| 首轮 T1 与紧接的 T2 | 同一获准 sender、应用、群、Agent、conversation 与 generation，经原注册回调输入两个不同 ID、带首尾空白的不同消息。本次第二条在 T1 outbox 持久化后到达，两个关联交付均为 `pending`，无 attempt 或回执，REST 调用和 sent 条目各为 0。未来接上 C2 后，将第二条安排在 T1 provider terminal 后、T1 外发回执仍扣留时。抓取实际协议输入并断言 **1** 次认证轨迹、**1** 次 `thread/start`、同一 thread 上 **2** 次 `turn/start` 和两个不同 providerTurnId。契约标记只在开线程出现一次。T2 封套仅含 T2 原文、内部 ID/seq 和空引用，无 T1 正文、契约或旧命令/最近 12 条历史。看到 accepted 时先核对游标及各自提交 ID，再按明确的 T1/T2 terminal 产生两个 outbox。在 C2 验收中先释放 T2 回执，最终两条各有正确的原外部 messageId、原目标和 **1 次** 实际发送调用；检查 `sourceKey → dispatchId → turnId → providerTurnId → outboxId → attemptId → externalMessageId` 完整映射。 |
| 按需历史及受众隔离 | T2 通过只读工具读到本受众 T1 的原文与依据 ID，读取顺序及页大小有界，陌生或私聊/其他群 ID 拒绝；附 100 / 1000 条历史的独立预算对照，断言同等施测当前文本/引用的 turn 封套不随历史条数扩大。历史通过受控存储/读取夹具注入，不能靠让 fresh pilot 收第三条消息预填。检查 `prepared` 未冒充 accepted、工具读取未冒充完成。 |
| 入口故障与隔离 | 重复同一事件保持同 dispatch；同 key 不同内容、外来或被替换后恢复的身份、过期原对象、第三条、非支持输入及撤权后的新动作均被拒绝。激活/派发 ACK 丢失时保留原操作和在途证据，只读对账，断言无第二次派发或由查询结果触发的发送。同一已圈定新受众的 legacy prompt/终端调用恒为 **0**；从未启用该受众的生产默认入口维持 legacy。 |
| 回执与生命周期故障 | 分别在 begin ACK 缺失、发送后超时/断连、发送后撤权并迟到回执、已获回执但 durable completion ACK 缺失时注入故障。无已知 begin 许可则发送 **0**；已进入原发送则至多 **1**。保留原 attempt 的 unknown/uncertain 与目标，只用原关联 lookup 或补记确证回执收敛。关停同栈 fence route/新发送/认证，然后等待原已进入的工作、持久化与物理 worker/transport 关闭凭据；未知父 job 或物理关闭不可确认时保留 Owner、报告未完成清理。 |
| 实际上线验收 | Root 获得明确授权并审查发布方案后，才用实际飞书接收、实际选定账户/native Codex 和实际原 REST 回执重做 T1/T2，核对相同计数、ID 映射、只读隔离和跨关闭后的 durable receipt，分别记录投递确认及实际 provider 用量。本次离线阶段只使用受控 fixture、本机进程 IPC 及现有 loopback MCP。真实账户/操作者、原生 Codex/登录、外部网络/SDK、模型成本、客户数据、build/deploy 均需独立授权。 |

## 迁移、回退和已知拒绝

- 当前生产默认 legacy。Pilot 只针对明确批准的 fresh 受众；有旧 Core 历史、SQLite 用量、待处理记录或 legacy writer 未证实释放即拒绝激活。现有私聊及原任务沿原绑定运行。正式迁移另经 Root 审查，按 channel/session 在空闲点执行，先导出原 ID、权限版本、历史/队列和原回执，再按原 ID 做可重复校验的导入，影子比对只读。旧 owner 确认释放后才考虑受支持的续接；当前 Codex pilot 的能力为 `resume:false`，现有上下文迁移仍待完成。
- 回退先停接、排空或冻结原目标，再保留原账本和原回执、核对后续写入及未定发送。保持已圈定受众拒绝 legacy，禁止回放、改目标、换 key 或覆盖 post-cutover DB。旧 context worker 拒绝 schema v5。若无法无损、成对恢复经核对的备份及兼容状态，保持只读维护。已发送、发送不确定及原始业务消息一律保留。
- 显式区分配置/认证拒绝、`activation_unknown`、须查询原状态的提交不确定、确定失败/空结果、送达不确定和 cleanup 未确认。无证据不记 sent 或补发。超预算保存已有原始记录并给出长度/引用限制；对入站层已拒绝的超大正文，验收不得假设已持久保存。现有 operator/account/cost 事项已由项目飞书提出，沉默不授予资格。当前可继续离线接线；若进入实际验收时才出现无法绕开的决策，仅经 Root ask 传达具体所需决定，由 Root 负责对外和发布。

基线依据
- `docs/superpowers/specs/2026-11-12-project-conversations-design.md` 第 7–12 节及 `docs/development-backlog.md` 的 11-21 核对。
- `docs/superpowers/reports/2026-11-15-managed-runtime-route-metadata.md` 的 Main/Runtime 与 facade 记录，及 `docs/superpowers/reports/2026-11-21-worker-interactive-auth-consumer.md` 的认证与原截止修复记录。后者的未提交措辞属报告写作时点，提交状态以上述 Root 更新为准。
- `docs/superpowers/reports/2026-11-16-reviewed-package-deployment.md` 的 v5/回退约束。

## 发送前切片验证记录

- 初始 RED 0/1（`/tmp/cingcing-prompt-main-red.log`）。真实 Main、原隔离连接、实际 ContextWorker、A2 和临时账本均已就绪，断言在缺少私有装配入口处失败。早期集成记录保留在 `green1`–`green3` 日志。前两次由测试探针误观测或干扰 WS ACK 引起，改用独立 MessagePort 观测原 ACK。第三次是测试只读 SQLite 观察器碰到 worker 的短事务锁，随后仅给只读观察器设置 100ms timeout。首次正例 GREEN 1/1 见 `/tmp/cingcing-prompt-main-green4.log`。
- 原四方法 facade 契约起初检出多出的方法（`/tmp/cingcing-prompt-main-facade-red.log`，0/1）。将装配入口移到独立的内部 Main export 后，该回归与两轮正例一起 2/2（`/tmp/cingcing-prompt-main-facade-green.log`）。该入口使用原对象与固定 fixture executable 的真实路径、摘要及模型 ID，合成记录无生产资格。
- 下列 Node 25.2.1 串行测试 227/227，零失败、取消或跳过（`/tmp/cingcing-prompt-main-final.log`，76.85 秒）。其中 6 个新顶层用例包括两个未发送 outbox、原 ACK 超时和迟到、身份 ABA、撤销及物理关闭。正例在 close 后核到了原 ContextWorker 的实际 close 事件、探针与 app-server 的退出回执，以及临时 HOME 配置清理。

```sh
node --test --test-concurrency=1 \
  test/prompt-integration.test.mjs test/plugin-owner-integration.test.mjs \
  test/plugin-isolated-adapter.test.mjs test/core-managed-runtime-routes.test.mjs \
  test/managed-runtime-route.test.mjs test/context-worker-interactive-auth.test.mjs \
  test/managed-outbound-protocol.test.mjs
```

## 重启受众栅栏复审

- `667c43e` 的故障 RED（`/tmp/cingcing-prompt-restart-red.log`）在同一 Core 状态上关闭后重启真实 Main，经新一代原隔离入口触发了 1 次 legacy Agent 调用。第二组 RED 0/2（`/tmp/cingcing-prompt-reserve-red2.log`）在持有原 Store 发布时发现认证声明已发出。
- `reserve()` 使用已有 Core 规则、原 attachment 绑定和原 Store 事务，只追加空来源且无 enrollment 的 `activating/activation_pending` 行。既有 64 条上限和同受众唯一性仍由原路径校验。已满或已选受众的原事务返回无 ACK 的确定拒绝。声明依赖原事务结果返回同一 activation ID，磁盘观察或迟到结果都不能恢复该决定。已有调用者仍由 `activate()` 隐式预留。预留决定、原发布完成、认证窗口和首次激活窗口各自沿原边界处理，未增加任何 Core 时间字段。
- 原认证 ACK 丢失后的同一 Core 真重启验证为 0 次选定受众 legacy 调用。迟到的原 ACK 无法恢复权限，其他会话仍进入正常 legacy。另一个用例实际完成 Core rename 并扣留原事务结果，预留在 5 秒拒绝，物理 worker 退出先于 Main close，直到交回原结果才释放 Owner。再次重启读回同一拒绝意向，没有声明或 inspect/enroll。
- 修正后 4 个重点回归 4/4（`/tmp/cingcing-prompt-reserve-specific-green.log`）。同一行的及时 ACK 后仍能完成两轮，已存在受众与满额均零声明。原无连接调用者仍记录 `blocked`，已准入的 legacy 在途回执仍由原路径收敛。
- 复跑上文同一 7 文件串行命令，227/231 通过，10 个顶层用例全通过（`/tmp/cingcing-prompt-reserve-final.log`）。其余四个均在最初的 fixture Owner 获取阶段报 `owner_busy` 或 `atomic_owner_busy`，精确筛选复跑 4/4（`/tmp/cingcing-prompt-reserve-owner-isolated.log`）。保留两个运行结果。本次只使用离线夹具，未打包或部署。

## P0-4 历史预算与隔离验收

基线为 Root `a2e660c`。两个独立的真实 Main/隔离入站/ContextWorker 夹具先完成 fresh 激活，再在该 Worker 已打开的同一个 ConversationStore SQLite 连接中分别写入 100 和 1,000 条合成的本 Agent 历史，以及一条同群另一 Agent 的隔离见证。测试父进程没有打开另一个 SQLite 连接。普通同群 `append` 仍返回 `activation_claimed`。种入记录不提交 task、dispatch 或发送尝试。另用原管理接口写入真实外群和私聊见证；这些夹具只证明受控历史存在时的行为，不提供旧会话迁移证据。

| 本 Agent 历史记录数 | T1 请求字节 / 序号 | T2 请求字节 / 序号 |
| ---: | ---: | ---: |
| 100 | 268 / 104 | 276 / 105 |
| 1,000 | 269 / 1004 | 277 / 1005 |

字节在原固定 app-server stdin 写入处实测，包含换行，并与 app-server 实际收到的请求记录交叉核对。每轮多出的 1 字节均对应原消息序号多一位。两组 T2 正文逐字相同，引用均为空。两轮走同一次 fixture 认证及同一 thread，初始化契约仅出现一次。两个 outbox 各自保持 `pending`，没有 attempt、receipt、REST 发送或 `sent` 记录。

第二轮使用该线程已有的实际 loopback MCP 客户端。4096 字节页返回长历史条目的原 ID、游标、原长度及 `needsRead`；同一 ID 的 `message_get` 返回完整正文。用同群另一 Agent 见证前的游标分页，只返回当前 Agent 的两条消息。按该同群见证、外群和私聊的真实 ID 查询均拒绝且无结构化正文，`includePeers:true` 的分页和按 ID 查询也被拒绝。固定 app-server SHA-256 仍为 `38e07286112eef27efbd4880200ab34ef139f10eecaf78ef11438e0c9abdf91f`。

**超长当前消息保留仍未验收。** 135,000 字节的合成消息通过 WS 规范化和原回调，随后被现有 128 KiB managed 限制以 `input_limit` 阻止入队。Core 保留原来源 ID 和输入摘要，provider 提交、可读账本正文、引用和用户可见发送均为零。期望保留可读原文或引用的因果 RED 仍在 `/tmp/cingcing-prompt-history-probe.log`。定向通过用例刻画当前硬拒绝；它与上文已经通过的历史长条目分页/引用回读是不同边界。仍需单独验收原材料保留和可操作的超限提示。

只读隔离用例将 provider grant 绑定到该群的非主 Agent，验证它不能自行扩为读同群其他 Agent 的授权。定向实测 2/2（`/tmp/cingcing-prompt-history-wire.log`）；以下串行回归 155/155，零失败、取消或跳过（`/tmp/cingcing-prompt-history-final.log`）。

```sh
node --test --test-concurrency=1 \
  test/prompt-integration.test.mjs test/context-worker-interactive-auth.test.mjs \
  test/context-worker-outbound.test.mjs test/codex-context-joint.test.mjs \
  test/codex-managed.test.mjs test/context-tools.test.mjs test/conversation-store.test.mjs
```
