# CONVERSATION-01 大 Prompt 替换验收与迁移计划

**交付目标**：飞书消息沿已授权的项目入口进入固定的房间和 Agent 会话。每个受管会话代际只安装一次短规则与工具契约，后续只提交当前消息和必要引用。历史按需、按范围读取。连续回合、重启及撤权均可用原始身份和持久回执核对，避免漏转、串话和重复执行或发送。

**执行边界**：本计划以 Root `a2e660c` 为源代码基线。本次仅交付文档。操作员组装、真机、扩容及迁移阶段分别由 Root 审查和放行。现有账户、模型与费用问题尚未获答，沉默不构成批准。当前阶段禁止真实账户登录、读取凭证或客户数据、调用外部网络、SDK、Codex 或模型、打包/部署、改 schema 或重写历史。

## 基线和可用入口

生产仍为 `b38085f`，默认走 legacy。2026-11-16 部署报告的九项连接、一次真实 owner 通知回执和 SQLite v4→v5 完整性是原部署证据。当前 Root 已有两轮前发送夹具、持久拒绝下沉受众、canonical 出站及五操作 IPC。两条 pending outbox 和模拟 app-server 两回合只证明其各自链段。`a2e660c` 新增 `assertTransportCredentialLeaseLocallyCurrent({credentials,lease,owner,projectId})`，能在无回调情况下检查原 lease，发送器的最终接线与原 Main 组合仍需过门。以[交付跟踪](../../development-backlog.md)确定顺序，以 [v5 部署报告](../reports/2026-11-16-reviewed-package-deployment.md)确定生产与恢复基线。

| 已有入口 | 当前可用范围 |
| --- | --- |
| 项目 CLI `node cli.mjs --connection <project>/.cingcing/connection.json`，JSON `history` | 项目令牌限定 Core 消息/决定。消息按时间和 ID 排序，`limit` 1–100，沿同一查询的 `nextBefore` 传入 `beforeId`。这是项目级读取，不能代替会话范围授权、SQLite 对账或完整导出。常规 `send`、`create-project` 和文档专用 `inspect-document`/`resume-document` 均不是受管 rollout 或 C2 对账入口。来源 [CLI](../../../src/cli.mjs)、[Runtime](../../../src/runtime.mjs)。 |
| Main 面板 `snapshot`、`inspect-inbox`、`inspect-legacy-inbox`、`inspect-outbound` | 有预算的状态视图及原 legacy 收件/发件只读观察。远端候选不是 durable receipt。`recover-inbox`、`retry-blocked`、`sync-native`、`acknowledge` 与 `cingcing.check` 会执行补收、重试、同步、状态修改或例行工作，不能用于影子审计。 |
| Main 面板 `bind`、`register`、`rebind`、`status`、`reconnect`、`policy`、`context-service`、`context-read` | 原项目运维。`context-service` 启动或替换指定项目的 journal worker。`context-read` 按 `id/deliveryId` 建立读取范围，内部 `ContextJournal.grant → record` 可能写 journal，不能作为只读迁移探针。项目暂停、重新绑定、重连和改策略不能代替精确受管审批、停写或迁移。来源 [Main](../../../src/main.mjs)、[ContextJournal](../../../src/context-journal.mjs)。 |
| 受管私有实现 | `claimAtomicManagedComposition` 用原 Main Store/Runtime/Owner/ContextProcess，route 走 `reserve → inspect → enrollFresh → dispatchPilot`，`lookupPilotDispatch` 仅核对原来源。`startAtomicManagedFixturePilot` 锁定 fixture 路径、摘要和模型，默认启动无声明。Context 控制的 `managedEnroll/Dispatch/Status/Reconcile/Stop` 及 grant/revoke 是私有控制。`claimContextManagedOutboundBridge` 的 `prepare/begin/complete/uncertain/lookup` 绑定原 fork 与原来源，尚无面向操作员的完整 managed 启停、迁移、接管或查账入口。来源 [route](../../../src/managed-runtime-route.mjs)、[控制端](../../../src/context-control.mjs)、[C2 桥](../../../src/context-process.mjs)。 |
| Profile、认证与会话存储 | A1 `createManagedPilotProfiles`/`createManagedPilotAuthority` 仅关联冻结 profile 和本地原权限，`decisionRef` 或 `status=approved` 不证明操作员批准。私有 device-code 来源验证精确 ChatGPT 账户及同进程启动策略，公开 CLI/工具不能指定这些输入。ConversationStore v5 的 `append` 按原来源去重，有范围读取和受管账本；普通注册/`append` 分配内部 ID，当前没有保留原 ID 的通用导入。`codex-managed` 明示 `resume:false`、`images:false`。来源 [profile](../../../src/managed-pilot-profile.mjs)、[A1](../reports/2026-11-15-managed-pilot-a1-offline.md)、[认证](../reports/2026-11-21-worker-interactive-auth-consumer.md)、[存储](../../../src/conversation-store.mjs)、[适配器](../../../src/codex-managed.mjs)。 |

## 每阶段交接凭证

- [ ] 填一条受控验收记录，写明候选 commit、Main/worker 配对哈希、schema、阶段、授权引用及范围、时间窗、原连接/绑定修订、原 owner/actor/endpoint/chat/project/channel/Agent/workspace、conversation/generation、profile/contract 修订。批准和放行状态只能来自对应原始决定。共享报告脱敏，私有核对保留精确原 ID，禁止记录 token、挑战码或默认保存完整正文。
- [ ] 按源记录 `eventId`、原飞书消息 `sourceKey`、输入摘要与字节数，关联 `activationId → enrollmentId → dispatchId → messageId/taskId → sessionId/generation → threadId/turnId/providerTurnId → outboxId/logicalKey → targetDigest/attemptId → receiptId/externalMessageId`。同一来源冲突须可见。时间戳、摘要相等、远端候选或当前 UI 焦点不能建立身份关联。以原 ingress、实际 provider 协议、原 outbound 请求和 v5 持久读回互证。
- [ ] 核对计数及分母。记录已接收、拒绝、去重、已持久入站、已提交、已接受、确定终态、待外发、发送中、已送达、未知、已确认关闭及未确认清理等状态。按来源和 attempt 逐条对账，每个源恰有一种当前处置，所有缺失/额外记录可解释。报告记录实际采集到的用量和费用或未知，输入字节数不能换算为总推理成本。分别标注已提交、已复审、已合并、已部署和已实际验收。

## 0. 离线联合验收

- [ ] 由 Root 在隔离临时 Core/SQLite 上，用原 Main/Runtime、模拟隔离入站、原 ContextWorker IPC、固定假 provider 与外发夹具执行下列清单。测试命令供候选版本审查使用，依赖只用已准备好的离线环境。首个命令覆盖当前合同；第二个新增缺失场景后再跑全组。保留原始退出码、失败和独立复测结果。

  ```sh
  node --test --test-concurrency=1 test/transport-credential-lease-local.test.mjs test/managed-outbound-sender.test.mjs test/context-worker-outbound.test.mjs test/prompt-integration.test.mjs
  node --test --test-concurrency=1 test/prompt-integration.test.mjs test/managed-runtime-route.test.mjs test/managed-executor-freshness.test.mjs test/context-worker-interactive-auth.test.mjs test/conversation-store.test.mjs test/context-service-grants.test.mjs test/context-tools.test.mjs
  ```
- [ ] 由原已验证的同一 actor、应用及受众入口提交两条不同来源、含首尾空白的合成正文。等 T1 provider terminal 后扣留其 C2 回执，提交 T2，再先释放 T2 回执。验收 1 次认证轨迹、1 次 `thread/start` 与契约确认、同 thread/generation 上 2 次 `turn/start`、2 个唯一 providerTurnId、2 个原目标 outbox、各 1 次夹具发送和 1 份持久且正确关联的夹具回执。重启只读核对仍为 2 条 sent。重复同一个来源、同 key 异文、拒绝的第三条、外来身份/过期对象、unsupported 命令/媒体/回复各自按原处置，新增 provider 提交和发送均为 0。受管受众从预留到停用/重启的 legacy 调用恒为 0。未受管对照沿原路径。
- [ ] 截取实际 `turn/start` 中的文本项，解码并逐字段等比对 `{current:{messageId,seq,body},references}`。T2 的原文和 ID/seq 完整，只有明确选取的引用（本 pilot 入口为 `[]`）。短契约只出现在 `thread/start.developerInstructions`，上轮正文、最近 12 条和通信 CLI 说明均未注入。分别在真实通过 fresh 激活后，由同一 child 持有的临时 SQLite 夹具写入 100/1000 条合成历史，再走原入口观测 T2。禁止激活前预填、第二 writer、第三条业务派发或向生产写夹具。保留实际 ID/seq，报告实际封套和协议的 UTF-8 字节数。另用固定 ID/seq、当前正文及引用的独立封套对照验证历史量不改变封套字节数；实际 seq 位数变化可解释字节差异，不修改实际身份来凑相等。单 text 项上限 128 KiB，数组编码上限 192 KiB，正文能通过 ingress 并不等于带 JSON 转义的封套合规。
- [ ] 模拟工具显式检索 T1 原文和依据 ID。验证 `conversation_read` 的 `nextAfter`、顺序、默认 50 条/16000 字节，显式范围 1–100 条、4096–262144 字节；单条超预算时保留带 ID 的 `needsRead`，只通过相同授权的 `message_get` 读取原文，拒绝超出传输预算的结果。独立对照不同项目、群、私聊和无 peer 权限的同群另一 Agent，均读不到正文；`includePeers:true` 不能增权。原授权撤后，旧 grant 的新读取计数为 0。
- [ ] 故障注入覆盖 activation/dispatch ACK 丢失、重启、原 begin ACK 不明、凭证回调重入撤销、发送超时、迟到原回执和 complete ACK 丢失。对照下方处置表，正例稳定收敛，负例跨重启无二次 provider 提交、无二次外发、无下沉、无无证据的 sent；确认真实子进程退出和 Owner drain，无法确认的工作保留原声明。以上任一计数或关联不合则停在离线阶段。现有只到 pending 的 Main 证据不能签署本门。

## 1. 真实试运行授权

- [ ] Root 取得显式批准并保留原决定。记录本次获准的操作者、合格原项目/owner 应用及一个真正 fresh 的既有受众、一个精确账户（email、planType、workspaceName 或显式 null，以账户引用对外）、锁定的 Codex 0.167.0 可执行文件真实路径/哈希与唯一 modelId、本次审批引用与有效期、已批准的账单路径（账户权益或经单独批准的计费）及用量范围。无论付费路径，本次最多 2 个显式提交。若批准指定硬性金额上限，记录金额/币种和实际强制机制；候选路径无法满足已批准的边界时停在离线。账户/模型/费用确认是现有未决事项，由 Root 处理。
- [ ] Root 审查具体候选版本、本机启动环境及私有操作员来源，分别确认实际登录与模型计费、真实飞书读写范围、所需的打包/发布权限。使用现有批准涵盖的参数，未经授权的范围继续关闭。fixture 私有入口、构造器字符串、登录挑战回调返回以及历史项目通知同意均不能授予本次资格。零新增提交或外发，直到授权、候选验证和阶段放行均有原证据。

## 2. 一个 fresh 受众的真实 pilot

- [ ] 开写前为 Core 与 v5 库做一致快照，记录原写入者、精确配对版本和可恢复点。用只读预检证明 Core 及 SQLite 无相关历史、待处理工作、旧会话占用或未解释来源，且旧 writer 不在飞行中。使用原项目与 Agent 身份和原 room，绝不造后缀把旧受众伪装成 fresh。没有合格受众则停。按原受众持久 reserve，经原事务 ACK 发送声明，收到原声明 ACK 后才允许 route 启用。首个获准来源触发同进程认证，账户与策略复查、精确两工具 inventory 均通过后才允许开 thread 和提交。账户/配置不符、认证超出原 5 分钟、原 15 分钟租约失效或丢 ACK 均停。
- [ ] 仅由获准 owner 发两条无敏感内容的顶层测试文本，T2 紧接 T1 terminal，由飞书实际入口执行阶段 0 的相同身份、合同、封套和来源链核对。记录 provider 实际版本/模型、终态和用量。必须有两个各自的实际 Feishu 原目标外发调用、两个不同的飞书外部消息 ID 和两条可重读的 v5 sent 回执，owner 现场核对该 room 内两条回复及原消息关联。T1 的回执若仍待保存则 T2 不依赖它，现场记录实际时序；扣留/乱序用离线证据。任何一次额度突破、未知、丢件、串房或身份变化均停，不追加第三次探测。
- [ ] 按原权限关闭/revoke，并按批准窗口作一次正常 writer 重启核对。两条 sent 记录与原 ID 保持，受众栅栏仍拒绝新提交/外发及 legacy 下沉，原 grant 无法读取，进程和 writer 确认退出。重启验证的是持久处置和隔离。当前 `resume:false`，该阶段不能证明重启后可继续原 provider thread。通过只签署单受众、两轮、锁定版本的 pilot。

## 3. 新启用项目或新会话

- [ ] 阶段 2 过门后，先实现下列 P0 批次入口及有界持续运行，在离线副本证明多于两条、快速连续回复、安装契约一次/代际、对照隔离及正常重启续接。pilot 的双源限制和原进程租约不能通过重建审批、清空槽位或换房间来充当长期运行。仅接受已获准启用的现有项目或日后按原 onboarding 完成的项目，本任务不创建项目或 Agent。
- [ ] Root 每批明确列出允许的 project/channel/Agent、可用能力和观察窗口。首批一个项目、一个新会话，连续 3 条独立来源后，在正常关闭/重启后继续 1 条。已接收的首批消息 4/4 可追、4/4 唯一持久 Feishu 回执，重复/错投/unknown/legacy 下沉均为 0；同 scope 恢复使用原 conversation 和经证明的 provider thread，规则版本与游标一致。另在离线测达到过程容量或租约边界时可解释的停止或已审定代际切换；禁止隐式开新 thread 掩盖失败。
- [ ] 分别核对应用配置、事件接收、owner、宿主信任、绑定、模型/会话就绪。记录审批等待期已入站记录的处置、观察窗口内缺失来源与原审计计数。重连时按原来源只读对账；没有足够读取证据则记录未知，暂停扩批。只在该批全部通过、撤权后新动作 0 且回退演练成功时扩大下一批。

## 4. 既有会话与历史迁移

- [ ] **盘点与备份**。按 project/channel/Agent（含私聊/群区别）建立清单。停该批接单并证明旧 writer 已排空并释放，包括外部 TUI。冻结一致性检查点，保存原 Core JSON、SQLite 一致备份、包及哈希、权限/绑定修订、时间和行数。记录所有原项目/Agent/room/conversation/generation、source/message/seq、任务/决定和原目标/交付/回执、未结状态。SQLite 只读核对 `PRAGMA user_version` 为 5，`PRAGMA integrity_check` 为 `ok`，`PRAGMA foreign_key_check` 零条。对目标现有 v5 副本与受管部署基线逐表核对。17 张旧表行数曾不减是 v4→v5 的历史证据，不能代替此次身份与状态逐条对账。
- [ ] **离线计划与对照**。已有 v5 行保持原 ID，按原来源关联。只在副本演练补齐有充分来源证明且尚缺的记录，保留原始正文、ID、顺序、权限、回复指向与状态；沿已有可验证映射关联 Core 与 SQLite 原 ID，不能按时间、文字或新 ID 猜 join。对账覆盖旧行 100%，原 ID、外部来源、目标及回执变化 0，重复/外键错误/无归属记录 0。第二次运行同一批次摘要应无写入差异。对不明 room/actor/endpoint、历史缺页、冲突 ID、未知提交及发送不确定单独保留原证据与处置，阻止相关 scope 接管，不能静默跳过。影子比较只比路由/范围/状态，不调用 provider、回放命令或发第二份通知。
- [ ] **正式切换门**。当前路径只允许 fresh 受众，已有 Core 历史或 SQLite 记录的范围不得走 `enrollFresh`。导入可检索事实也无法搬移 provider 推理状态。只有旧 writer 的实际释放、该 provider 的精确 thread 续接能力、同一 Agent/room 的原授权、契约版本/游标及重启后连续两条各一回执均得到证明，才签署该范围完整替换。现有 `resume:false` 明确阻断原 thread 接管；尚未启用的既有范围可维持明确标记的原 owner 路径。获批的受控新 generation 属于单独的会话切换，保留原记录及检索与中断说明，不能计为原 thread 续接。已启用范围遇阻保持受管栅栏和只读维护。
- [ ] **正式替换门**。每个宣称支持的 provider/version 和输入范围分别完成阶段 3–4。核对目标批次未解决的身份、数据差异、未结任务/回执均为 0；仍未支持的范围单独列清。只有批准范围全部有验收记录后才可取消其旧的大 prompt 默认路径。

## 故障处置与回退

| 已知事实 | 操作与停线条件 |
| --- | --- |
| 配置/授权明确拒绝、未开始或超预算 | 保留原拒绝与源标识，支持安全长度内的原文核对。区分 ingress 拒绝时尚无持久正文与已持久但 provider 封套超预算。无实际 begin 或原提交授权，发送及提交计数为 0。 |
| activation/dispatch ACK 缺失，或 provider 接收/终态不明 | 保持栅栏和 reservation。仅按同一 activation、原 source 或精确 provider turn 查询，沿原记录附确证。服务重启无证据时继续 unknown；不再 activate/dispatch，不合并为完成或另开任务。 |
| C2 pending、begin 未知、sending 或 uncertain | pending 是结果待投递，不能称 sent。没有原 begin 许可，物理发送为 0；begin 一旦进入发送，最多 1 次实际请求。对原 attempt 做只读 lookup，已取得的精确原请求回执可持久补记，旧操作的迟到回执只能结清其自身。查询、不匹配回执、候选消息、超时和 `recoverSending()` 的 `recovery_unqualified` 都不产生发送许可。未知照原记录保留。 |
| 撤权、进程关闭或清理未知 | 先同步暂停受管 ingress、新提交、新 tool grant 和新 begin，再等待原已进入的工作、持久回执和物理关闭。记录确认/未知的具体资源，未知时保留 Owner/工作区 reservation，无第二写入者。 |
| 回退触发 | 停该批写入，撤审批和 grant，保持受管路由栅栏；从最新一致快照对账入站、状态、出站及 post-cutover 增量。冻结 unknown/sent 的原目的地、键和状态，无 replay、换键、改目标或 legacy fallback。先演练兼容的 Main/worker 对在 v5 副本保留栅栏及后续写入。v4 备份只可与匹配旧包成对恢复，且须先证明停写、完整保留/核对后续记录和原回执、不会重新接入已标为受管的范围。旧 context worker 拒绝 v5，禁止单独降级、改 `user_version` 或用旧库覆盖后续写入。无法证明无损或旧包无受管栅栏时保持停写/只读维护并保留证据。 |

## 剩余代码任务和各自退出条件

以下任务供 Root 排期和审查，本计划不新增 Main、sender 或历史实现。

| 优先级与依赖 | 有界改动与独立退出条件 |
| --- | --- |
| P0 · 采用当前主线 1–4 的证据 | 由现有责任线完成 `managed-outbound-sender` 的原 begin/C2 与被动最终 lease/WS attempt 检查，`main.mjs` 挂同一原连接/Owner，并对同一 admission 调度。复用已有合同和测试，补齐阶段 0 两轮、故障与历史矩阵。此处以根目录集成证据为依赖，不再建平行链路。 |
| P0 · 最小可信 pilot 装配 | 在原 `main.mjs` / A1–A3 边界接一个私有、默认关闭的显式作用域启停与只读状态入口。复用原 Store/Tracker/Owner、profile、原授权/启停证明和 fork；接受真正已批准的操作员来源及固定启动标识。将合成操作员和 fixture provider 用于正反控制。`test/prompt-integration.test.mjs` 验证启动缺批准/退出/restart/撤销时零启动或零追加，候选 ID 与审批、账户、费额独立可核对，已退役审批无法恢复，无公网/项目 token 动作暴露。 |
| P0 · 新范围持续运行 | 在 `managed-runtime-route.mjs`、`managed-executor-store.mjs` 和现有适配器内做独立的默认关闭批次能力。保留 pilot 双源规则。定义受管范围持久 allow/deny、明确的队列/出站容量和租约停止行为，利用原 v5 发送容量槽和事务，先验证两个在途槽饱和时停接、原回执结清后推进。留存不确定 attempt 及其占用，不释放以便重发。实现并证明锁定版本的精确 thread 重启续接前不发布阶段 3；不支持的情况下明确阻断。阶段 3 离线矩阵通过即结束该代码切片。若必须改 schema，单独提交方案给 Root 审查。 |
| P0 · 已有数据迁移预检与受控应用 | 先沿 `ConversationStore` 和原 Core 增加可重跑、只读清单与影子比对，复用原 scope/来源及 receipt。用现有 v5 合成副本演练无遗漏、含未知的拒绝、备份恢复、原 ID 与批次幂等核对。只有预检证明有缺行且可保留原身份才做小范围受控导入，事务失败原样回滚；全量老 thread 续接取决于适配器真实能力与旧 writer 释放。禁止借通用 append 重新生成 ID 或自动回放。 |
| P1 · 能力扩展和呈现 | 复用原状态投影，呈现本批范围、支持矩阵、续接/只读/未知/容量。Claude、Pi、群聊 A/B、多 Agent 路由、媒体及受管控制命令按原待办各自验收，禁止用当前 Codex fresh pilot 签署。 |

待 Root 对外确认的仅是现有试运行参数与该次允许的真实操作范围，以及随后每批的选定范围。若届时原 thread 不支持续接，现有范围采取明确新代际也须由 Root 记录对应决定。
