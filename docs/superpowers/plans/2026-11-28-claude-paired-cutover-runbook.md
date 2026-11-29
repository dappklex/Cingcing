# Claude 私聊切换/回退运行手册（C 线：隔离切换顺序、状态异常、验收清单）

适用范围：普通服务 → 配对候选（Claude 私聊切换）→ 配对回退 → 对账，由单执行者按序执行。
基线：代码树 `33bbd2e`（含 `b9c681d`），证据分支 `shuli/claude-release-rehearsal`。
临时整合（未冻结）：分支 `shuli/claude-release-integration`，HEAD `2909659` = `ca90e31`（产品 `42b3392`（含 `0ca8944`）+
A 线发布层 `a95fa1a` + 本线切换清单）+ `4bdcfa3`（本手册）+ `82014e8`（发布器补丁：同阶段补回执、双库封存 /
成对备份 / 对账保留对照，只动 `scripts/stage-owner-pilot.mjs`、`scripts/release/claude-handover-proposal.mjs`、
新模块 `scripts/release/claude-ledger-retention.mjs` 与测试）+ `00ae79a`（本手册）+ 合并 DeepSeek R2 `33b1a4c`
（协调线 `msg_455adce786ee`：保留独立路由时也按 handover 生效围栏目标，动 `src/main.mjs`、
`src/managed-claude-routing.mjs` 与三个测试文件）；可在其上执行的证据与仍缺项见 §10。§1–§9 保留 33bbd2e 基线的记录，
各缺口在整合 SHA 上的状态以 §10.5 为准（§6 逐项标了状态）。
本手册只写隔离环境已实测、或可按发布器代码静态核对的步骤。真实宿主（loader、批准、真实 `orca`
CLI）归 A 线；同库回退的独立复验归 B 线；生产切换另走当前宿主获准的流程，本手册不授权任何生产动作。

## 1. 隔离证据（33bbd2e，全部不触宿主、飞书、生产站点）

下表是 33bbd2e 基线上的记录。其中「gap」缺陷行与两条 `todo` 行所述缺口已由 A 线 `a95fa1a` /
产品 `0ca8944` 修复，并在整合 `c09668c` 上转绿（`test/claude-paired-fallback-entry.test.mjs` 现为 8 条：
7 通过 + 1 跳过，见 §10.4）；本节的「复跑」预期值只对 33bbd2e 成立，整合 SHA 的复跑见 §10.2。

| 用例 | 证明什么 | 结果 |
|---|---|---|
| `test/cutover-connections.test.mjs`（6） | 连接保护原则（纯函数 `scripts/release/cutover-connections.mjs`）：目标须有同代真实连接；保护集合 = prepare ∪ 停机前两次受信观测中实际就绪者 ∪ 目标；完整活跃名单逐 ID 核对；启动前已离线者单列不承诺；九个全在保护集合则要求全恢复 | 通过 |
| `test/claude-handover-switch-receipt.test.mjs`（1） | 切换回执 `claude-handover-switched.json` 未落到 stage：重跑在写入前拒绝（`owner_pilot_handover_in_effect`），`record-candidate` 无回执不接受（`PILOT_START_UNAVAILABLE`）；仅凭 Core 记录与写者视图对账即可补发回执，决定不重复、账本字节不变；与写者视图不符的回执不接受（整合 `82014e8` 起发布器自己补写，见 §9、§10.2） | 通过 |
| `test/claude-paired-rollback.test.mjs`（5） | 产品入口：候选的真实 sent/uncertain/claimed 行在普通入口逐行保留，旧 claim 仍拒、不重发，新来源与其它项目走普通路径；残留选择文件的三种形态（重组 / 无法装配则整体拒绝 / `claudeRouting:false` 与目标过滤） | 通过 |
| `test/claude-paired-fallback-entry.test.mjs`「refuses …」（1） | 正式回退入口在触碰站点前拒绝：Core 账本被改、写者锁仍在、凭据日志未清、HOME 不符；拒绝不留锁、不写文件、不调 CLI | 通过 |
| 同文件「the established formal fallback entry reopens …」（1） | 候选谱系配对回退入口重开停机的双账本站点：同两份账本文件，Claude 全部行保留（仅头部页变），旧 claim 拒绝，uncertain 不重发，新来源经 Orca CLI 普通写入，其它项目照常，Core 行只增不减 | 通过 |
| 同文件「restart: …」（1） | 回退入口正常写入后重启再开：Claude 34 行全部保留、旧去重（claim）仍拒、Core 顶层记录不变、再写 2 条普通投递 | 通过 |
| 同文件「gap: …」（1） | **缺陷记录**：守卫只哈希 Core 三文件；`managed-claude.sqlite` 缺失时回退入口照常打开并把已认领来源当普通消息服务 | 通过（记录缺陷） |
| 同文件「old ordinary 772e40f …」（1） | **反例**：旧 r13 普通包（`git archive 772e40f`，同款打包）在已切换站点正常激活、不动 `managed-claude.sqlite`，但把 uncertain 那条已认领来源送到普通终端——文件仍在不等于去重仍在 | 通过（记录反例） |
| 同文件两条「acceptance: …」（2） | **待 A 线修复的验收项**（`todo`，当前失败）：残留选择文件不得为已回退目标重组路由；另一项目的独立 Claude 路由不得被误停 | todo |

复跑：

```sh
cd <worktree at 33bbd2e or the frozen SHA>
# 旧 r13 普通包对照（只读导出树，不改 git 元数据；锁文件与 33bbd2e 相同，可链接本树 node_modules）
mkdir -p /tmp/cingcing-772e40f && git archive 772e40f | tar -x -C /tmp/cingcing-772e40f
ln -s "$PWD/node_modules" /tmp/cingcing-772e40f/node_modules
CINGCING_OLD_ORDINARY_ROOT=/tmp/cingcing-772e40f \
  node --test test/cutover-connections.test.mjs test/claude-handover-switch-receipt.test.mjs \
  test/claude-paired-rollback.test.mjs test/claude-paired-fallback-entry.test.mjs
```

需要本机 Claude Code 2.1.81（`/opt/homebrew/bin/claude` 或 `CLAUDE_CODE_EXECUTABLE`），否则回退两类用例跳过。
预期：`tests 19`、`pass 17`、`todo 2`（两条 acceptance 在 A 线修复前失败，失败信息分别为
“the residual selection re-composed the switched route: Claude replies 1, model requests 1”和
“the switched target was re-assembled … model requests 1”）。

## 2. 事实与术语

- 发布器：`node scripts/stage-owner-pilot.mjs <action> <stage目录> [flags]`，站点规格在 `<stage>/site.json`。
  动作（`scripts/stage-owner-pilot.mjs:103-129`）：`prepare`、`prepare-after-r4`、`prepare-after-r5`、
  `prepare-after-r7`、`prepare-after-r8`、`prepare-after-r8-recovery`、`prepare-after-r9`、`prepare-after-r10`、
  `prepare-after-r11-selection`、`prepare-after-r13-diagnostics`（P1）、`prepare-after-settlement`（P2）、
  `verify`、`verify-packages`、`verify-rollback-state`、`seal`、`record-candidate`、
  `observe-before-rollback`、`switch-claude-handover`、`seal-rollback`、`reconcile`。
- 配对包由 `prepare` 从同一代码树构建：候选 `<stage>/candidate`（入口 `scripts/release/owner-pilot-entry.mjs`），
  回退 `<stage>/rollback`（入口 `scripts/release/owner-pilot-fallback.mjs`，schema 6 时调用普通入口）。
- 两份账本：Core 的 `conversations.sqlite`（持久记录在 `state.json`）；Claude 的 `managed-claude.sqlite`
  （claim、投递、回执）。停机备份与回退守卫只覆盖 Core 的 `state.json`、`conversations.sqlite`、
  `credential-intents.json`（seal `scripts/stage-owner-pilot.mjs:1291`、seal-rollback `:1682`，`scripts/release/owner-pilot-site.mjs:356-363`）。
- 切换决定只由受信写者在 `switch-claude-handover` 一步做出并写入 Core（`ownerPilotClaudeHandover`）；
  回执 `claude-handover-switched.json` 是派生记录。

## 3. 回退包裁定（协调线 2026-11-28）

- 旧 r13 普通包（`r13-diagnostics-280/ordinary`，772e40f）**取消**作为候选写入后的回退目标：该树没有任何
  Claude 代码，锚项目私聊在回退期间全部走普通路径且无账本去重（B 线与 C 线各自独立复现）。
- 回退目标取候选谱系自带的 `<stage>/rollback`：明确禁用本次切换的 Claude 路由，保留只读 claim/记录围栏。
  在 33bbd2e 上**不能记通过**（缺口见 §6 的 R1、R2、R3）。A 线 `a95fa1a` 修复后，打包回退入口在进程层
  （替身宿主、首站形态）的 R1、R2 与入口级 R3 已在整合 `c09668c` 上复验通过（§10.4）；真实 loader 下的
  成对入口与冻结 SHA 上的复跑仍缺（§10.5），冻结前不记最终通过。
- 只有该构件不能满足时，才考虑对 R13 做最小适配（那是新包身份，需重新批准）。

## 4. 切换顺序（单执行者）

每一步写明输入、输出、通过条件；任一停止信号（§5）出现即停，按该步的“回退点”回到上一个已证实状态。

### 包顺序：P1（只结清）→ P2（Claude 交接）（裁定 `msg_35f4acb9d670`，Opus 接线复核无阻断）

事实：站点钉定 pin 与 Claude handover 候选的**可推导窗口不重叠**——pin 的 activationId 只在链尾（续期尾）仍
enabled 时可推导（close 把链尾写成 blocked/closed 之后永不可再推导），而交接提案（`claudeHandoverProposal`）
只在全链 formally closed 且物理已结清之后才可推导。两窗一前一后、无任何共同状态，所以一个包不能
「load → 结清 → switch」：P1 的 stage 里没有交接提案，switch 会以 "Stage carries no Claude handover candidate" 拒。
可运行顺序是**两个包、两次 prepare**（下方 §4.0–§4.11 是单包内的步骤细节，两段命令在这里逐条给出）：

**P1 —— 只结清包：带 `--owner-settlement-message-id`，不带 `--managed-claude-proposal`**

```sh
# 前置核对（§4.0，只读）
node scripts/stage-owner-pilot.mjs prepare-after-r13-diagnostics \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/<p1-stage> \
  --owner-settlement-message-id <现场验证过的 Core 消息 id>     # 七字段 pin 只读推导（§10.2 1h）
node scripts/stage-owner-pilot.mjs verify <p1-stage>                          # §4.2
orca plugin dev unload <r13-diagnostics-280/ordinary> --json                  # §4.4（操作者，需批准）
# §4.5 归档原插件目录：<r13 路径> 改名为 <p1-stage>/retired-prepilot-root，原路径只留 cli.mjs 桥
node scripts/stage-owner-pilot.mjs seal <p1-stage> --stable-administrator-inputs --no-independent-config-server   # §4.6（seal 的 assertRetired 要求归档改名已发生，故归档在 seal 之前）
orca plugin dev load <p1-stage>/candidate --json                              # §4.7 → 退出码 3 → 操作者 --approve <候选指纹>
node scripts/stage-owner-pilot.mjs record-candidate <p1-stage>                # §4.8
# 结清：运行中候选的**面板动作** close-owner-pilot（stage 脚本没有此步；候选的 main.mjs 才有该入口）。
#   输入恰三字段 {projectId, activationId, authorizationMessageId}，
#   取 <p1-stage>/site.json 里 ownerPilotSettlementSite 的同名字段（projectId / 启用中续期尾 activationId /
#   钉死的已验证消息 id）。
#   命令行形式（与 switch 的 decide 同一通道；要求候选已 load + approve）：
# orca plugin dev request <ABS p1-stage>/candidate close-owner-pilot \
#   --data '{"projectId":"<site.json ownerPilotSettlementSite.projectId>","activationId":"<…activationId>","authorizationMessageId":"<…messageId>"}' \
#   --timeout-ms 60000 \
#   --environment local --json
#   注：--timeout-ms 60000（默认 30 s）；超时若发生在提交之后，同参重试走幂等的已结清分支，安全。
```

- 「**结清之后再 prepare 且带 flag 会被拒（not the enabled renewal tail）**」：pin 的 activationId 只在续期尾仍
  enabled 时可推导；close 把链尾写成 blocked/closed，此后任何带 `--owner-settlement-message-id` 的 prepare 都拒绝
  ——P1 必须（也只能）在结清前 prepare。重复 close 是幂等的已结清分支（保留记录原样返回）。
- **close-owner-pilot 的连接门**（裁定 `msg_869a2e120c3d` 二(a)）：入口在读任何数据之前先 `assertSiteCurrent`
  （`src/main.mjs:3846`，函数 `closeRetiredOwnerPilot` :3838 起）——锚项目在**调用时刻** `connectionStatus !== "connected"` 即拒
  `pilot_feishu_unavailable`（面板包装为 `action_failed`），**零写入、可重试**。同一实例上同参重试得到同一拒绝
  即是「被拒不毒化实例」的证据（离线预演三连拒、state 摘要不变，§10.2 1i）；处置 = 等连接稳定后在**同一实例上
  重试**，不必重新 stage。
- **close-owner-pilot 的 CLI 调用形式**（1.4.280 / 1.4.281 CLI 帮助已核：形式相同）：`orca plugin dev request <dir|plugin-key> <name>
  [--data <json>] [--timeout-ms <ms>]`（默认 30000、上限 120000），输出 `{pluginKey,name,result}`；handler 错误 →
  `plugin_request_failed` + `requestCode`。面板点击是替代形式；**此 CLI 形式在真实宿主上的首次验证 = 切换当天**
  （预演用 worker.call 直调）。`plugin_request_failed` + `unknown_method` / `unavailable` → 停，报告协调线。
- **尾路由窗口（结清前不得触发）**：从现在（r13 仍在服务）到 P1 的 close 记录写入为止，owner 若在锚私聊再发
  任何消息，尾路由会新增 dispatch / launch 行 → 先在 P1 的 close 上拒（`pilot_predecessor_unconfirmed`，
  或 "Retired owner tail receipts disagree"）；close 若已过，P2 的 prepare / switch 以 `PILOT_CHAIN_MISMATCH`
  （经 `CLAUDE_HANDOVER_UNSETTLED`）拒。结清前 owner 不得向该私聊发消息；若已发生 → 停，报告协调线。
- 生产锚项目此刻在抖动（裁定 二(b)：协调线 00:41 只读看到 connected；本轮两份副本一份 connected、一份
  reconnecting）。切换当天按 §4.3 / §5 的连接窗等待；**P1 的 close 与 P2 的 switch 受同一类连接门约束**。
- 预演边界声明（裁定 二(c)）：本轮 P1 结清预演跑在**再锚定副本**上——仅 `ownerPilotLedger.ledgerFileId` 由生产的
  `f6ffa6ef…` 改写为副本库自身的 `dd62131c…`（副本 (dev, ino, birthtimeNs)），其余逐字段未动；**仅限预演，绝不用于
  生产**（生产锚必须始终指向那一个真实账本文件）。生产文件的时点身份证据已留档（§10.5 第 17 条），切换当天须重读。

**P2 —— 交接包：`prepare-after-settlement`（前任 = 已结清的 P1 候选），不带 settlement flag，带 `--managed-claude-proposal`**

```sh
node scripts/stage-owner-pilot.mjs prepare-after-settlement \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/<p2-stage> \
  --managed-claude-proposal <claude-proposal.json 绝对路径>
node scripts/stage-owner-pilot.mjs verify <p2-stage>
orca plugin dev unload <p1-stage>/candidate --json            # 卸载已结清的 P1 候选（§4.11 第 1 步同形）
# 归档 P1 候选目录（§4.5 同形：<p1-stage>/candidate 改名为 <p1-stage>/retired-pilot-root，原路径只留 cli.mjs 桥；
#   P2 site 记录的 retiredRoot 即此路径，seal 的 assertRetired 要求改名已发生 → 归档在 seal 之前）
node scripts/stage-owner-pilot.mjs seal <p2-stage> --stable-administrator-inputs --no-independent-config-server
orca plugin dev load <p2-stage>/candidate --json              # → --approve <候选指纹>
node scripts/stage-owner-pilot.mjs record-candidate <p2-stage>
# 录入 live 网关启动时读取的那把 Claude 凭据（唯一录入面 set-claude-credential，即 claude-managed.mjs 的
#   claude:<projectId>:<profileId> 读取点；不是模型映射）。没有这把凭据，每次 Claude 私聊启动都停在
#   waiting_credentials（静默：来源已认领、不再重派）。owner 本人亲手执行，value 不经协调线
#   （2026-11-29 实际上线时由协调线代为执行（用户授权），见 §10.5）：
#   orca plugin dev request <ABS p2-stage>/candidate set-claude-credential \
#     --data "$(cat <仓库外 0600 文件>)" --environment local --json --timeout-ms 60000
#   （0600 文件内容恰为：{"projectId":"<e8bb718d-…>","profileId":"<提案里的 profile.id>","value":"<GLM key>"}）
#   projectId 的来源：P2 提案（--managed-claude-proposal）里绑定工作区的 projects[].projectId
#     （managed-claude-routing.mjs 的绑定读取路径 :341-402 / :506-522），不是随手标识符。
#   本步任何 plugin_request_failed 都停，报告协调线（错误消息只含静态文案，绝不含 value）。
#   value 经 --data 进入本机进程 argv 列表（同机用户可见；设计已接受此面）。
#   原子路径经 transport-credentials 日志提交：journal 未走到 acknowledged 即拒绝且零写
#     （transport-credentials.mjs:320-331）；若宿主侧写入失败，该实例进入 drain 不再重放
#     （credential-completion.mjs:318-326），journal 中该 key 停在 writing，此后任何原子实例的凭据
#     读写一律拒 credential_write_unreconciled（transport-credentials.mjs:320-331；设计如此，
#     plugin-owner-boundary-design.md:172-180），且发布闸门同样拒之（单一实现 assertSettledJournal，
#     实际闸门五处，stage 侧四处按动作与时机定位——在 stage-owner-pilot.mjs 内全局搜
#     verifyStartingJournal / assertSettledJournal 即达，不钉绝对行号：prepare 家族经
#     verifyStartingJournal（prepare 本身按 schema-5 要求 journal 不在场；各 prepare-after-*，
#     含 prepare-after-settlement，按 schema-6 要求 journal 在场且已结算；调用点在该分支的
#     schema 事实核对之前）；verify 两个分支各过一次闸门——活体分支在 verifyLivePackage 与
#     assertLiveAtomic 之后，dead 前任分支在 deadHandoverPredecessor 证据链重跑之后；seal 在
#     受限产物核对之后、SQLite 快照独立性核对之前；seal-rollback 过两次——首次激活前分支经
#     verifyStartingJournal，其后 writerExclusion 取锁前无条件 assertSettledJournal，
#     checkQuiescentHost 之后、handoff.json 写入之前再 assertSettledJournal 一次；以及 fallback
#     入口 owner-pilot-fallback.mjs:247 的激活门 assertSettledJournal——writing 拒、unreconciled 过；
#     close-owner-pilot 没有 journal 闸门，close 路径不读 credential journal）；候选带一次性
#     candidate-attempt.json 不可重载（owner-pilot-entry.mjs:119-128）→ **停、报告协调线；
#     不得重载、不得重录**。结算 = 协调线放行后，按序：
#     (1) 若失败候选仍注册，先卸载它；确认该站点无原子实例运行；
#     (2) 重启整个 Orca 宿主进程（不是只卸载/重载插件）——宿主代际围栏：插件退出取消的是
#         响应投递，不是未决的宿主写效果（installed-orca-secrets-contract-review.md:37-43,
#         144-171）；hostPid/runtimeId 反正会变 → 之后必须重新 prepare；
#     (3) 无原子实例运行时执行结算工具
#         node scripts/release/settle-credential-intent.mjs <stateDir> <key> <writeId>
#           --failed-stage <失败 p2-stage 绝对路径> --confirm <journal 文件 sha256>
#         （语义=把该精确 intent 标为 unreconciled 终态：epoch/writeId 原样保留、该 key 的读
#         一直拒绝、只有同 key 全新写入可过（epoch+1）。--failed-stage 必须是失败 stage 的真实
#         绝对路径且等于其 site.json 的 stage 字段；site.json 须带 stateDir/runtimeId/home/
#         hostProfile/hostPid，candidate-attempt.json 须在场、hostPid 与 site 一致、其 pid 已不
#         在运行（候选先卸载）。工具以该 site 自己的 home/hostProfile 读取 orca status（与
#         hostQuery 同一解析），同 runtimeId 或同 hostPid 即拒——同一宿主代际不得结算，不存在
#         环境变量注入缝。writerExclusion（worker.lock）互斥全程持有 + lsof 无写持有者；全部
#         参数/证据核验先于取锁（打错参数连 worker.lock 都不碰）。先落 0600 时间戳备份（目录
#         fsync），审计两段式：journal 模块写之前先落 "attempted" 审计 <备份名>.audit.json
#         （0600、文件+目录 fsync；含失败 stage、两代 runtimeId 与 hostPid、失败候选 pid、
#         工具散列、操作者，永不含 value），提交成功后原子改写为 "abandoned"（补 after sha256）；
#         改写失败 = 结算已持久、审计停在 attempted，工具拒并给出路径——这是唯一允许的非零写
#         结局；重跑已结算的 key 会在拒绝里指认该 attempted 审计路径。回执静态，remainingWriting
#         = 仍为 writing 的 intent 数；备份之前的拒绝一律零写，备份之后只剩备份与 attempted 审计；
#         残留不止一个 intent 时逐个结算）；
#     (4) **停，报告协调线**：「失败 P2 之后如何回到 P2」的重新 prepare 路径尚未交付（已登记为
#         切换前必须补齐项）——prepare-after-settlement 要求在位写者 = 已结清的 P1 候选
#         （stage-owner-pilot.mjs:813-823 → owner-pilot-settled-predecessor.mjs:39-72），而
#         P1 候选早已卸载并归档（<p1-stage>/retired-pilot-root，seal 的 assertRetired 要求改名已
#         发生）且候选一次性不可重载；fallback 入口又钉 process.ppid === site.hostPid
#         （owner-pilot-fallback.mjs:187-193）→ 全宿主重启后没有任何 staged 包能加载，r13 普通
#         包同样已归档。此时站点停在什么状态、以何种方式恢复服务，由协调线裁定（本 runbook 不
#         给命令）。停机报告须记录：备份路径、attempted/abandoned 审计路径、结算回执。两条事实
#         随报告带上：(a) managed-claude.sqlite 由 handover 生效后的首次成功路由装配创建
#         （managed-claude-routing.mjs:427→:454，pilotHandoff 的 ownerPilotHandoverInEffect
#         在效检查要求 handover 已生效），
#         而本凭据步先于 switch → 失败后 stateDir 不会有该文件（seal/switch 对 unreconciled 无
#         额外拒绝；重录前该 key 的每次启动以 credential_write_unreconciled 失败，设计内）。
#         (b) 不变式：fallback 入口与候选都绑定宿主代际（site.hostPid 钉 / 一次性
#         candidate-attempt.json），恰与结算工具拒绝同代际互补——这条围栏不变。普通 fallback
#         入口的逐 key 读拒绝**已交付**（即本段旧文把「必须同时获得逐 key 读拒绝」记为该路径
#         验收条件的 R-r2-2 收口；d558cfc 轮复核记录在案）：schema-6 fallback 分支以
#         `withCredentialJournalGate` 包裹宿主（`fallback-credential-gate.mjs`，接线
#         `owner-pilot-fallback.mjs:261-266`，闸门本体 `:128-155`、包装 `:157`；src/ 不动，
#         只有这个知道自家 stateDir 的合成入口付费 journal 读），拦截 host.call 的
#         secrets.get/set/delete 与 loader 顶层 secrets 便捷成员（形参形状逐一对应；拒绝在裸
#         宿主调用之前抛出，零宿主 I/O、值不出宿主）——「secrets 直达宿主、见不到 unreconciled
#         journal、一加载即可读到未知值」的旧结论作废。触发条件（每次拦截调用同步读盘、
#         fail-closed，`fallback-credential-gate.mjs:94-120` 读、`:86-87` 码）：无 journal 文件 =
#         无键，照常放行；journal 不可读（坏 JSON / 顶层非对象 / 缺 keys 表 / version ≠ 1 /
#         非 ENOENT 读错误）→ 拒 `credential_journal_unreadable`；keys 表中任一条目为 writing
#         intent、null、无 phase 或未知 phase → 整个命名空间拒 `credential_write_unreconciled`；
#         所请求 key 的 phase === "unreconciled" → get/set/delete 一律拒
#         `credential_write_unreconciled`（set 亦拒：本入口不是重录入口，重录只走原子入口的
#         epoch+1）；其余键照常可用。运维操作不变式：激活门 `assertSettledJournal`
#         （owner-pilot-fallback.mjs:247）依旧「writing 拒、unreconciled 过」——fallback 能引导，
#         但 unreconciled key 的每次凭据读/写/删以 `credential_write_unreconciled` 拒（launch 读
#         拒 → 会话不启动；凭据面板同样拒），与候选侧重录前的启动失败同码；恢复仍只经原子
#         入口同 key 全新写入（epoch+1）。行为钉 = `test/claude-fallback-credential-gate.test.mjs`
#         9 例。不变的部分：verifyStartingJournal 的 stage 侧实现（stage-owner-pilot.mjs:485-493）
#         仍接受 unreconciled，「失败 P2 之后重新 prepare」路径仍未交付（步骤 (4) 停）——变的
#         只是：即使将来在新宿主上重新 prepare 并引导 schema-6 fallback，未知值也不再可读。
node scripts/stage-owner-pilot.mjs switch-claude-handover <p2-stage>   # §4.9（受信写者决定，一次性）
```

- **P2 的 prepare 动作已交付（本整合线，前任 = 已结清的 P1 候选，证据绑定而非路径绑定）**：`prepare-after-settlement`
  不再看 r13 档案——在位写者（worker.lock 持有者的唯一 Context 子进程）必须**就是**某个 staged `candidate` 包，其
  stage 的 `site.json` 指认它且带七字段 `ownerPilotSettlementSite` pin；随后逐项证据核对（全部只读，任何拒绝零写：
  stage 目录不建、state.json 不动）：P1 包文件按 P1 自己的 `artifacts.json.candidate` 清单逐一 sha；记录的
  `candidateGeneration`（P1 record-candidate 的 `candidate-complete.json`）必须正是当前进程对；Core 的
  `ownerPilotSettlement` 与 P1 pin 逐字段相符（activationId / authorizationMessageId / ledgerFileId / 锚
  projectId·ownerId·chatId·ledgerFileId / 授权消息 `source.messageId`）；物理账本身份 = pin.ledgerFileId；
  `pilotSettlement` 实判 settled；链尾 activation = pin.activationId 且 blocked/closed。宿主按 1.4.281 校验；
  P2 的 site 记录**惰性携带两把钥匙**，各自只在其可推导窗口内取得、之后照记录传递：pin 自 P1 的 site.json 原样
  誊入（close 之后 pin 不可再推导——尾已 closed，P2 的 prepare 从不重新推导）；`managedClaudeRouting` 在 P2 的
  prepare 时由 `--managed-claude-proposal` 提案推导（提案只在已结清后可推导，§4.1 通过条件）。两把钥匙都
  随 site 记录进入候选包 config。不带 settlement flag，
  带 `--owner-settlement-message-id` 即拒（任何读取之前），拒绝理由原样透出。红对照钉死：`prepare-after-r13-diagnostics`
  的 oldRoot 仍从 r13 回执档案推导、Context 子进程按 `<r13 路径>/context-worker.mjs` 匹配、逐一 sha r13 包文件——
  P1 归档后机械拒绝；在位写者不是候选包（真实在位写者只读 CLI 拒绝）、未结清、结清记录与 pin 任一字段不符、
  物理账本被替换、P1 清单漂移、记录代次漂移——各自拒绝且零写；P1 record-candidate 之后一致地换包 + 重算清单
  也拒（「Settled predecessor inventory receipt changed」——受信运行在真包存活时写下的 `artifactsSha256` 回执
  无法被事后重臂，8455f9e）。测试 `test/claude-release-prepare-after-settlement.test.mjs`
  12/12（源接线 S1、模块绿 S2、证据红 S3a–S3f、CLI 红 S4a–S4d，`--test-concurrency=1`）；相邻发布层套件全绿
  （settlement-site/pilot-settlement/retired-tail-close/site-pin 32、handover-proposal/ledger-retention/handover-switch 24、
  atomic-predecessor/recovery/pair-bundle/v6-fallback 19）。P2 提案派生不放宽（仍要求已结清，`CLAUDE_HANDOVER_UNSETTLED`），
  所以 P2 的 prepare 只能发生在 P1 的 close 之后——先后顺序不可交换。
- **P1 代次回执的信任边界（照实，e686a8e 一轮追问的结论）**：`prepare-after-settlement` 绑定的
  `candidate-complete.json`（8455f9e 起含 `artifactsSha256`）是**完整性证据，不是认证链**。它能闭掉的缺口是
  「P1 record-candidate **之后**一致地换包 + 重算清单」（S3f：事后交换重臂不了受信运行写下的回执）；它**不**
  证明「P1 stage 目录从未被改动」——回执与被哈希的文件（包本体、`artifacts.json`、`candidate-writer.json`、
  `candidate-attempt.json`）同住在 `<p1-stage>/`、同权限，谁在 record-candidate 之后整体一致重写这些文件，也能
  重写这份回执本身；没有任何更外层的哈希链或签名把它钉住：`candidateGeneration` 只哈希
  `candidate-writer.json` / `candidate-attempt.json` / `<backup>/handoff.json`，清单标记就是 `artifacts.json`
  自身的 sha，批准指纹是宿主 asar 常量（批准指纹现值的证据来源 = `r13-diagnostics-280/restore-281.json` 的记载 +
  下次 prepare 的 verifyLivePackage（`scripts/stage-owner-pilot.mjs:412-427`）；只读 CLI 不暴露批准指纹，
  窗口前只能核 consentFingerprint），而 P1 的 `site.json` 在 prepare 时写下、早于回执存在。结论：该绑定在
  操作者信任域内成立（能写 stage 目录的人权限等价于操作者本身），切换当天照 §4 实跑即是同一信任域内的复核，
  不额外增大或减小信任面。
- 离线预演未覆盖（裁定 二(d)，§10.5 第 17 条）：真实 close 越过连接门之后的持久化（首次真实 close 就是生产步骤
  本身，需用户同意）；已结清**真实**站点上的 P2（新动作的合成站点证据与 CLI 级红已交付，真实站点实跑待切换当天）。
- **回退/回滚包的事实（照实，不在本轮扩大改动）**：回退包与候选包出自**同一次 prepare**（成对包由同一 stage 的
  `site.json` / `artifacts.json` 记录，回退入口与 seal-rollback 读的都是 P2 自己 site 记录里的前任证据），所以不存在
  也不需要「回退包单独在 P1 之后 prepare」的第二个动作——P2 用 `prepare-after-settlement` 一次成对备齐；
  P1 的回退包同理随 P1 的 prepare 备齐（前任 = r13 普通包）。若未来回退包要在 P1 之后**单独**重做 prepare，
  同一前任证据问题照样适用，届时另行交付。

### 0. 前置核对（只读）

- 输入：`orca status`、`orca plugin list`、`<stateDir>/worker.lock`、r13 回执（`release-site.json`、`verified-baseline.json`）。
- 核对：宿主进程与 runtimeId 与 :262-266 的期望值一致；已注册插件是现网普通包 `r13-diagnostics-280/ordinary`；
  `worker.lock` 的 pid 仍存活且其命令行以 loader 结尾；唯一 Context 子进程；SQLite 无第二写者（lsof）。
  现宿主比对期望值 = 2026-11-29 10:11:47 宿主升级到 1.4.281 后的只读回读（窗口内重读）：loader
  `84e63c7a74775b5c3d13435034ca2686e66c2dc5f09c42de787ef9942b2eb425`，app.asar
  `dd75b675e6f360d87d87f3ffcc9732b85e01bd85305f114581fbd2eab79d4a77`，Orca 1.4.281，runtimeId
  `b2ce1a44-880b-4590-96f2-ff0482656fbd`，pid 66460（pid 与 runtimeId 每次宿主重启都变，以窗口内 `orca status`
  现读为准）。**r13 回执（`release-site.json`、`verified-baseline.json`）里的 hostPid / runtimeId / loaderHash /
  asarSha256 是 1.4.280 时代值，不与现宿主比对**（1.4.280 宿主已不存在）。回执仍提供两项：**sqliteId**
  `16777234/20003217/1794560851365693092`（物理账本身份，与宿主无关；prepare 自身的物理账本门
  会再核（`scripts/stage-owner-pilot.mjs:677` 记录 sqliteId、`:908-910` ordinary-r13 比对、`:958` site 记录））；**活跃项目清单**取自 `orca status` 现读
  （`r13-diagnostics-280/restore-281.json` 记 10:16:29 为 9/9；该文件没有 sqliteId / 项目数）。
- 首站的 Claude 绑定范围（2026-11-28 只读核对，整合时复核，§10.3）：本轮目标 = 锚项目
  `e8bb718d-7afe-421b-b4ab-1e679fa6f2ec`（生产 `ownerPilotLedger.projectId`）；生产 `claudeLedger` 与
  `ownerPilotClaudeHandover` 均为 null，无 `claude-routing.json`，无 `managed-claude.sqlite`。A 线真实宿主上的
  只读 prepare（`/Users/shuli/orca/projects/Cingcing/.superpowers/releases/loader-rehearsal-280/site.json`）同样记 `claudeLedgerId: null`、
  无 `claudeRoutingSelection`、同一 runtimeId（注：该 site.json 的 runtimeId `871c7b4a…` / hostPid 45091 /
  loaderHash `3d2b34dc…` / asar `d3176585…` 是 1.4.280 时代值，对现宿主不再构成证据，其 site 记录现在会被
  assertHost 拒；`claudeLedgerId: null` 的事实与宿主无关，仍有效）。切换当时须再核一次，不符即停（§4.1 的证明）。
- 停：任何一项与回执不符；`managed-claude.sqlite` 已存在（现网普通包从未创建它）。
- 注意：R12 候选曾因宿主升级后 hostPid 变化被入口拒绝（“Unexpected production owner pilot loader”）；宿主重启即需重新 prepare。
- **宿主版本门（切换窗口内不得升级 Orca）**：prepare 严格要求 `appVersion === "1.4.281"`
  （`scripts/stage-owner-pilot.mjs:976-980`）。asar sha 是代码常量钉死（`scripts/release/owner-pilot-site.mjs:27`
  的 `ordinary281HostHash`，1.4.281 生代）；loader sha **不是**代码常量——prepare 时逐站记录
  （`scripts/stage-owner-pilot.mjs:955`），之后每步与入口比对（`scripts/release/owner-pilot-site.mjs:232`、
  候选入口 `scripts/release/owner-pilot-entry.mjs:48`）：prepare 之前 loader 变了会被接受并记录进新 site，prepare
  之后变才拒。真实升级后的拒绝映射：最先抛的是 assertHost 的 `Orca host/build changed since staging`
  （prepare :975、跨世代 handover prepare :698、verify :1114（dead 分支 :1099）、switch :1341、
  record-candidate :1457、reconcile :1721、seal / seal-rollback 经 checkQuiescentHost
  （`scripts/release/owner-pilot-site.mjs:345`）、候选入口 :48）；`Unexpected running publish host` 只由
  prepare :979 抛（inspect-handover-predecessor 的宿主核对 :580 同文案）。任一出现 → 停，重新 prepare。
- **窗口前只读核对（自动更新）**：`orca status --json` → `result.runtime.remoteUpdateSupport`（2026-11-29 10:5x
  读值 `{installMode:"interactive", automatic:true, reason:"available"}`）。不改 Orca 的更新设置（宿主配置；
  interactive 下装更新需要重启 Orca）。若显示有可用更新：协调线在开窗前告知负责人——**窗口期间不得重启
  Orca**；代码门只能事后拒（升级后最先拒的是 prepare :975 的 assertHost `Orca host/build changed since staging`，
  其次才是 :979 的 `Unexpected running publish host`）。

### 1. prepare（只读于现网）

- 命令：P1（只结清）`node scripts/stage-owner-pilot.mjs <prepare 动作> <新 stage 目录> --owner-settlement-message-id <已验证消息 id>`；
  P2（交接）`node scripts/stage-owner-pilot.mjs <prepare 动作> <新 stage 目录> --managed-claude-proposal <claude-proposal.json 绝对路径>`。
  两包的先后顺序与 close-owner-pilot 步骤见本章开头「包顺序」小节；两次 prepare 的 flag 互斥，不得同包。
  `<prepare 动作>`：P1 用 `prepare-after-r13-diagnostics`（前任 = r13 普通包），P2 用 `prepare-after-settlement`
  （前任 = 已结清的 P1 候选，逐字段证据核对，见本章开头「包顺序」）。历史对照：33bbd2e 的现有动作都拒绝现网前任；
  A 线 `a95fa1a` 补了面向普通前任 r13 的动作，本整合线补了 P2 动作，
  真实宿主上的只读回执是 `loader-rehearsal-280/{site.json,prepared.json}`（基线 f1b361df…、来源 276d038…、
  9 个活跃项目、prepare 时 7 个已连接，§10.5）。本线的隔离运行用的是 A 线同一工具，见 §10.2。
- 前置：工作树干净；stage 必须满足 `dirname(stage) === realpath(<主工作树>/.superpowers/releases)`
  = `/Users/shuli/orca/projects/Cingcing/.superpowers/releases`（`scripts/stage-owner-pilot.mjs:615`、
  `:820`；stage 须绝对路径且不存在）；脚本必须**从冻结 SHA 的工作树运行**——脚本 `root` = 脚本所在树
  （`:94`），全部 git 调用 `cwd: root`，主工作树 `/Users/shuli/orca/projects/Cingcing` 当前在 `e48c249`，
  不是候选。旧写者唯一。
- 输出：`site.json`、`artifacts.json`、`prepared.json`，候选与回退两个包目录。
- 通过条件：提案派生成功（`claudeHandoverProposal`：锚 `ownerPilotLedger` 在、试点已结算、原路由已正式关闭）；
  记录本次 prepare 时的连接观测（供 §4.3 的保护集合）。
- 通过条件（裁定 `msg_dd916876144b`，冻结前必过）：证明站点只存在本轮目标的 Claude 绑定——可信选择文件
  （`claude-routing.json`）、Core 记录与待保留状态（两库）一致。发现其它既有或历史可能有 claim 的 Claude
  绑定且守卫不能保护 → 拒绝本次配对发布并报告；其它普通项目不受影响。这只是证据不足时的发布前置，
  不是产品的全局单项目限制。建议把证明结果写入 `site.json`，供 seal / seal-rollback 核对。
- 前提（整合 SHA 实测，§10.4）：`claudeLedgerId: null` 的候选新建形态只在“目标是锚项目且切换后 handover
  生效”时能被 `seal-rollback` 封存——Core 只在 handoff 组合下固定 Claude 账本记录（`fixed` +
  `fileId`）；非锚目标的候选新建账本停在 `unregistered`，`seal-rollback` 以
  “Rollback Claude ledger is not the file Core fixed” 拒绝。首站目标即锚项目，成立；换目标须重核。
- `claudeRoutingSelection` 只写 prepare 能归属到本次范围的项目：回退入口发现条目不在
  `claudeRoutingSelection` 内即整站拒绝（“Fallback Claude selection is not attributable to the staged scope”，
  实测），处置是重新 prepare，不在现场改文件。
- 回退点：无（未触碰现网）。`mkdirSync(stage)`（`scripts/stage-owner-pilot.mjs:711`）之前失败：删除 stage 目录即可；
  `:711` 之后（build `:712`、`bundleOwnerPair` `:725`、`site.json` 先写 `:734`）失败会留下半成品 stage
  （生产仍未触碰），处置同为删除 stage 目录后重跑。

### 2. verify（只读）

- 命令：`node scripts/stage-owner-pilot.mjs verify <stage 目录>`。
- 通过条件：清单摘要一致、宿主身份未变、前任写者仍是记录的那一个、提案的试点启动可用。
- 写面（照实）：「只读」指不动现网与 Core；当在线连接集合 ⊄ 已核集合时，verify 会向 **stage 目录**追加
  `prestop-connections.jsonl`（停机前连接观测，`stage-owner-pilot.mjs:1202`）——这是 verify 唯一的写面，
  落在 stage 侧、永不触现网。

### 3. 停机前健康检查

- 目标项目（本轮切换私聊所用项目）必须有同代真实连接：Core 标签 `connected` 且 live transport
  `available/connected`，且 transport 代号一致（`projectConnection`）。只有标签没有 live transport 视为未知，不算连接。
- 保护集合 = 目标 ∪ prepare 时实际就绪者 ∪ 停机前最后一次受信观测中实际就绪者；完整活跃名单逐 ID 核对，
  多一个少一个都拒绝（`cutover_roster_changed`）。
- 启动前已离线或无法证明的项目单列（`offlineAtStart` / `unknownAtStart`），本轮恢复不承诺它们。
- 三例已演练：目标先断 → `cutover_target_unavailable`，整体不动；受保护的非目标未恢复 →
  `cutover_connections_unrecovered` 并点名；原离线项状态可见、不拒绝。
  （照实：`cutover_roster_changed` / `cutover_target_unavailable` / `cutover_connections_unrecovered` 三个拒绝码
  来自 `scripts/release/cutover-connections.mjs` 的纯函数，**未接入发布器**。verify / record-candidate 实际的
  连接拒绝文案是 `Pilot start blocked: the original project roster or worker has not recovered` /
  `Pilot start blocked: required connections have not all recovered: <ids>`（`scripts/release/owner-pilot-site.mjs:498`
  / `:502`）；候选侧 close / switch 面板的连接拒绝才是 `pilot_feishu_unavailable` / `pilot_site_roster_changed`。）
- prepare 时记录的 `connectedAtPrepare` 越大，后续 verify / record-candidate 的保护集合越大 → 在连接最好的
  窗口做 prepare；任一连接门拒绝 = 等待后重跑（不写现网与 Core；stage 侧可能已留 `candidate-writer.json` /
  `prestop-connections.jsonl`，重跑安全），不放宽断言。
- 真实宿主观测（只读，2026-11-28）：A 线 17:20 prepare 时 `connectedAtPrepare` 只有 7 个项目，目标
  `e8bb718d` 与 `2b64552d` 当时未连接；18:03 的探针看到 9/9 连接。连接会抖动，所以停机前这一步不能靠
  prepare 时的观测：目标必须在停机前最后一次受信观测里真实连接，否则 `cutover_target_unavailable`。

### 4. 卸载现网普通包（操作者动作，需批准）

- 命令：`orca plugin dev unload <r13-diagnostics-280/ordinary> --json`。
- 通过条件：Main 与 Context 进程均已退出（`assertPredecessorsExited`）；`worker.lock` 已释放；
  `conversations.sqlite` 无 `-wal/-shm/-journal`；lsof 无持有者；`conversations.sqlite.owner.sqlite` 仍在。
- 停：旧写者未退出、锁仍在（`Legacy writer lock still present`、`A previous SQLite writer is still open`）。
- 回退点：重新 `orca plugin dev load <r13 ordinary> --approve <指纹>`，同内容身份（r13 回执记录的做法）
  （归档已发生时须先反归档，见 §4.11 第 3 步）。
- 照实注记（R3）：§4.11 第 1 步的关闭窗口注只对带 Claude 路由的候选（即 P2）成立；本步卸的是 r13
  （P1 候选亦然），无 Claude 路由，不适用。

### 5. 归档原插件目录（手工，与 A 线核对；在 seal 之前——seal 的通过条件要求归档已完成）

- 把原插件目录改名为 `<stage>/retired-prepilot-root`，原路径只留 `cli.mjs` 桥（`retiredPluginRoot`：
  原路径不得再含 `orca-plugin.json` / `main.mjs`，`cli.mjs` 哈希须与 `site.json` 的 `cliHash` 一致）。
- 两个归档变体照写：P1 归档 r13 普通包目录为 `<p1-stage>/retired-prepilot-root`；P2 归档已结清的 P1 候选目录为
  `<p1-stage>/retired-pilot-root`（P2 site 记录的 `retiredRoot` 即此路径，P2 的 seal 同样要求改名已发生）。
- **归档目标名不得已存在（操作要点）**：`/bin/mv <候选> <已存在的目录>` 不报错（退出码 0）而是把候选**嵌套**
  进那个目录；随后的 seal 以 `Wrong archived plugin directory` 拒。若目标已存在，先移走/删除目标目录再 mv。
- 停：`Original approved path can still be a plugin`、`Original Core/Context directory changed`。

### 6. seal（停机后、加载候选前）

- 命令：`node scripts/stage-owner-pilot.mjs seal <stage 目录> --stable-administrator-inputs --no-independent-config-server`。
- 输出：`<stage>/stopped-backup/{state.json,conversations.sqlite,credential-intents.json,handoff.json}`。
- 通过条件：`checkQuiescentHost` 全过（插件未注册、前任已退出、**原目录已归档（§4.5）**、无 SQLite 写者、无锁）；
  审计平衡；受限可执行文件 pin 一致；schema 与批准范围未变；备份期间状态未变。
- 停：`Old plugin root is still registered`、`Original Main/Context exit unconfirmed`、`State changed during backup`。
- 照实：`stopped-backup/` 一经 `mkdirSync`（`:975`）建立后若失败，重跑前先移除该目录（重跑撞原始 EEXIST；
  其中只是生产三文件的副本，生产文件未动）。
- 照实（RR 跟进轮 D5）：seal 的 rename 序列**不是原子的**；工具按**单用户串行**使用。dead 分支的残锁
  退役改名（`scripts/stage-owner-pilot.mjs:1254`，全部只读门之后、`writerExclusion` `:1257` 之前）落定后，
  其后的静默门或备份写入若拒绝：残留锁**已被退役**（`stale-worker-lock.json` 已落 stage、stateDir 里不再有
  `worker.lock`）；下次运行没有残锁可退役（dead 分支仅在 `worker.lock` 在场时走 `:1236-1254`），若届时又出现
  新残锁而 `stale-worker-lock.json` 已在，则以「Residual worker.lock's retirement target already exists」拒
  （`:1246-1248`，工具不覆盖）——由操作者裁定处置。
- 已知缺口 R3（冻结前必须通过，裁定 `msg_dd916876144b`）：`managed-claude.sqlite` 不在备份内（现网此刻本就没有它；
  候选运行后才会有）。seal 与 seal-rollback 都要核对两库的实际身份、只读完整性/结构与保留证据，不只看大小。
  整合 SHA（`a95fa1a` 起）的 seal-rollback：Core 记录为 `fixed` 的候选新建账本须满足
  `claudeLedgerFileId(core) === sha(identity(实际文件))`，否则 “Rollback Claude ledger is not the file Core fixed”，
  通过后写 `<stage>/claude-ledger-evidence.json`（`sqliteId`、`ledgerFileId`、写者 pid）；账本消失须无回执，
  既有账本（`claudeLedgerId` 字符串）须仍是 prepare 记下的那一个（`scripts/stage-owner-pilot.mjs:1352-1390`；
  seal 的 Claude 账本证据 `sealedClaudeLedger` `:1287-1290`，seal-rollback 的 claude-ledger-evidence 写出
  `:1650-1666`、"not the file Core fixed" `:1659`、既有账本一致 `:1669-1673`，进程层实测见 §10.4）。备份仍只含 Core 三文件，Claude 账本的保留证据 = 实际身份 + Core 的 fileId + 该回执。
  整合 `82014e8` 补齐（隔离样本 `test/claude-ledger-retention.test.mjs`，§10.2）：seal 在拷贝任何文件之前按
  prepare 记下的 `claudeLedgerId` 核对——`null` 则路径必须仍空（否则 “Claude ledger appeared before the seal; re-stage
  the release”），字符串则必须是同一个文件（“Old Claude ledger is gone/replaced since prepare”）——再对 Core 的记录
  核 `fixed` 且 `fileId === sha(identity)`、无 `-wal/-shm/-journal` 旁件、只读 `quick_check` / `foreign_key_check`、
  本路由的表结构（`claude_dm_sources`、`claude_fenced_sources`、`claude_withdrawn_turns` 等），任一不符即拒绝，
  不建备份目录。通过后把 Claude 账本成对拷到 `stopped-backup/managed-claude.sqlite`（`COPYFILE_EXCL`，不覆盖），
  在 `handoff.json` 里单列 `claudeLedger: {file, identity, fileId, sha256}`——identity 记的是**现网文件**的
  dev/ino/birthtimeNs，副本自己的 inode 不算身份；Core 的 `files` 契约不变。没有账本时记 `claudeLedger: null`。

### 7. 加载候选并批准（操作者动作，需批准）

- 命令：`orca plugin dev load <stage>/candidate --json` → 退出码 3 `approval_required` →
  操作者 `--approve <候选指纹>`。
- 候选入口守卫顺序（`scripts/release/owner-pilot-entry.mjs`）：loader 身份 → 宿主 → 前任退出 → 原目录归档 →
  交接回执 → 审计 → 清单 → 账本身份与受限可执行文件 → 写者排他 → 备份哈希 → 一次性 `candidate-attempt.json`。
- 停：候选无法启动（任一守卫拒绝，或 `candidate-attempt.json` 已存在）；账本身份不符。
- 回退点：在候选未做任何写入前，卸载候选，按 §4.4 的回退点恢复 r13（归档已发生时须先反归档：先停、
  报告协调线，见 §4.11 第 3 步）。**候选一旦写入 Claude 账本，
  回退目标只能是 `<stage>/rollback`（§3）。**

### 8. record-candidate

- 命令：`node scripts/stage-owner-pilot.mjs record-candidate <stage 目录>`。
- 前置：`candidate-attempt.json` 在；启动完成；连接满足 §4.3 的保护判定。
- 输出：`candidate-writer.json`、`candidate-complete.json`（记录唯一已核验写者）。
- 停：存在第二个写者；受保护连接未全部恢复；名单变化。
- 切换之后重跑本步：回执必须属于面前的这次候选启动——回执的 `generation` 与本步
  重取的 `candidateGeneration` 深度相等，否则 `PILOT_START_UNAVAILABLE`（§9）。
  （照实：`observe-before-rollback` 在本站**不可用**——`scripts/stage-owner-pilot.mjs:1540` 要求
  `atomicPredecessor.release === "r11-selection"`，P1 / P2 stage 没有 `atomicPredecessor`，即以
  `Unsupported maintenance predecessor` 拒（零写）。本站的回退连接证据 = verify 的
  `prestop-connections.jsonl`（`:1202`）与 seal 的 `connectedBeforeStop`（`:1314`）。）
- **停止句（RR 跟进轮 D4，裁定方案 A「运行不变量 + 手册停止句」；代码级重派生 = backlog 不做）**：
  prepare 与 record-candidate 之间 Core（`managedClaudeRouting` / `managedClaudeHandover` / 结算）
  **不得变化**。若本步以 pilot start unavailable / handover binding 类理由拒绝——拒绝码字面量
  （照代码写准）：`PILOT_START_UNAVAILABLE`（`scripts/release/claude-handover-proposal.mjs:454` /
  `:456` / `:457` 的 `pilotStartCurrent`，本步经 `scripts/stage-owner-pilot.mjs:1473` 与 `:1527` 调用）；
  handover binding 类 `CLAUDE_HANDOVER_UNSETTLED`（同模块 `:66`）、`CLAUDE_HANDOVER_SETTLEMENT_STALE`
  （`:80`）、`CLAUDE_HANDOVER_BINDING`（`:73`、`:166`、`:176`、`:283`、`:285`——在 prepare / verify 面
  浮出，与本步拒绝同义：Core 在窗口内变了）——**停止**：不要重试 record-candidate；按既有流程处理：
  回退 = §4.11（`:504` 起）；重新 prepare = §4.1（`:295` 起，stage 目录不复用、新开 stage dir）；
  复跑核对 = §7（`:693`）。

### 9. switch-claude-handover（受信写者决定，一次性）

- 本步属 **P2**。P1 在 §8 之后走 close-owner-pilot（面板动作，见本章开头「包顺序」）即告结束，不进本步——
  P1 的 stage 没有交接提案，switch 会以 "Stage carries no Claude handover candidate" 拒。
- 命令：`node scripts/stage-owner-pilot.mjs switch-claude-handover <stage 目录>`。
- 前置：§8 已跑过（`candidate-writer.json` 在；`candidate-attempt.json` 由候选启动写入）；发布器环境没有 `TZ`
  （候选启动时刻从 `ps lstart` 读，按系统时区；发布器带 `TZ` 会把它算错 → “The publisher's TZ would misdate the
  candidate's start”）。
- 流程：`generation = candidateGeneration(spec, Main pid, Context pid)`（A 线 `owner-pilot-site.mjs`：尝试记录、已记录写者、
  站点与两个进程身份；`candidate-complete.json` 在时与它的 `generation` 深度相等）→ 读 `<stage>/claude-handover-intent.json`
  （本步授权，见下）→ `claudeHandoverSwitchRefusal`（候选在位、本 stage 无回执、绑定未变、试点已结算、写者视图一致；Core 已持有
  handover 时再核对其摘要与写者视图，并核对补写证明）→ 不属“派生时已生效”且尚无授权时写授权（`wx`，不覆盖）→
  `claudeHandoverSwitchEntry`（只有 Core 未持有时才调用写者
  `orca plugin dev request <stage>/candidate decide-owner-pilot-claude-handover --data {projectId}`）→
  `claudeHandoverSwitchReceiptRefusal` → 写 `<stage>/claude-handover-switched.json`（`wx`，不覆盖；`generation`，`decided`，
  补写时另有 `reissued:true`）。
- 停：任一 `CLAUDE_HANDOVER_*`（含 `CLAUDE_HANDOVER_FOREIGN_RECEIPT`、`CLAUDE_HANDOVER_ALREADY_SWITCHED`、
  `CLAUDE_HANDOVER_GENERATION`、`CLAUDE_HANDOVER_OTHER_STAGE`）、`PILOT_START_UNAVAILABLE`；写者返回已生效但没有回执——
  此时**不得重跑决定**（产品侧：Core 记录已生效时受信写者拒绝第二次决定；发布器侧：Core 记录已生效时根本不调用写者）。
- 操作提示（切换当天，本步任一拒绝浮出时）：先取**错误首行**——hostQuery 自 e70d8d6 起把非零子进程退出的回执码
  提为首行「Original host receipt unavailable: <code> (exit N)」、回执原文随附（若仍是裸抛，则从转储 stdout 的
  回执里取 `error.code` / `requestCode`）；再核 `<stage>/claude-handover-intent.json` 已写而
  `<stage>/claude-handover-switched.json` 不在——即「已提议、未切换」状态；按 §4.8 的处置完成后再重试本步
  （「写者返回已生效但没有回执」的情形**不得**重跑决定，见上）。
  另照实（§4.8 / §4.9 的停信号都适用）：发布器 CLI 只把 message 打上屏（`scripts/stage-owner-pilot.mjs:1076`、
  `:1173`、`:1205`），code 不出现在 stderr，须按文案识别拒绝；「Original host receipt unavailable: <code>」首行
  只覆盖 hostQuery 子进程非零退出，不覆盖发布器自身的 `need()` 拒绝。
- 回执补写（整合 `82014e8` 起有补写；**代次绑定**为本轮修订，隔离样本 `test/claude-handover-switch-receipt.test.mjs`
  3 条：进程层 + 纯函数证明 + 发布器接线按位置；§10.2 1d）：
  - 候选派生时 handover 已生效的 stage（重新 prepare 的候选）：重跑本步只按 Core 记录补写回执（`decided:false`），不调用写者；
    不需要授权（派生时的 `inEffect` 摘要就是它的证明）。
  - **同一 stage 内**决定之后回执丢失：重跑本步先把本步一贯的核对走完——站点（stage 根、宿主 pid / `runtimeId`、
    Main 写者、唯一候选 Context 子进程）、身份（`sqliteId`）、目标（projectId、锚、私聊绑定）、记录（Core 的 handover
    摘要 = 候选的 `anchorDigest` / `activationsDigest`，写者快照 = Core 记录）——再核**补写证明**，全部成立才继续；
    不调用写者，回执写 Core 的条目并标 `decided:false`、`reissued:true`、`generation`，之后 record-candidate
    照常受理（observe-before-rollback 在本站不可用，§4.8）。
  - 补写证明（`claudeHandoverReissueRefusal`）= (1) 面前的候选启动有可信记录：`generation.main` 是 `ps` 的 `ppid, lstart, command`
    行，能严格读出启动时刻（星期、月、日、时分秒逐一回读）；(2) 本 stage 在询问写者**之前**写下的授权
    `claude-handover-intent.json`：`{stage, generation, projectId, anchorDigest, activationsDigest, writtenAt}`，其中 `generation`
    与面前的逐字段相等、stage 与摘要与候选相等；(3) Core 记录的 `decidedAt` 不早于该启动时刻、也不早于授权的 `writtenAt`。
    只有 `runtimeId` 相同或摘要相同都不够：同一 runtime 里可以有不同候选启动，同一摘要可以是另一阶段做的决定。
  - 冲突即拒绝、不写文件：Core 持有的是另一份决定（`CLAUDE_HANDOVER_BINDING`）、写者视图与 Core 记录不符
    （`CLAUDE_HANDOVER_WRITER_VIEW`）、站点不再结算（`CLAUDE_HANDOVER_UNSETTLED` / `…SETTLEMENT_STALE`）、
    另一 stage 的回执（`CLAUDE_HANDOVER_FOREIGN_RECEIPT`）、回执已在（`CLAUDE_HANDOVER_ALREADY_SWITCHED`）。
  - 证明不成立也拒绝、不写：没有可信启动记录、没有授权、授权属于另一次启动 / 另一个 stage / 另一组摘要
    （`CLAUDE_HANDOVER_GENERATION`）；决定早于本次启动或早于授权（`CLAUDE_HANDOVER_OTHER_STAGE`）。此时**不走自动补写**，
    Core 的记录留给受控恢复：重新 prepare 的候选派生时 handover 已生效（§4.1），走上面“派生时已生效”的核对路径。
    修订前封存的 stage：其回执没有 `generation`、也没有授权文件——record-candidate 以 `PILOT_START_UNAVAILABLE` 拒绝，
    同样重新 prepare（B 线观察：修订前封存的 stage 须重新 prepare）。
  - 即将做新决定时，stage 里已有授权必须是面前这次启动的（上一次运行询问写者失败、没有留下决定时，重跑照常决定）；
    属于另一次启动的 → `CLAUDE_HANDOVER_GENERATION`。
  - 产品 decide 的幂等另计（协调线 `msg_6cc8a2db7903`），本补丁不动 `src/`。
  - 真实宿主上的丢回执补写演练仍缺（§10.5）。seal-rollback 与回退入口不读回执，所以 §4.8 在本步之前已完成时回退
    不受影响。

### 10. 切换后健康检查

- 快照：`ownerPilotStartAvailable:false`；`ownerPilotClaudeHandover` 带 `decidedAt/notBefore`；
  仅目标项目的路由为 composed；其它项目仍走普通路径并能收发。
- 回退入口保留了独立路由、不带目标的 R2 形态（`33b1a4c`，协调线 `msg_0b5d2131fb23` 裁定保留）：面板对目标明确给出
  `ownerPilotClaudeRouting = {projectId, status:"suspended", code:"claude_handover_without_route", fenced:true}`
  ——目标锚私聊被记录围栏（一次 owner 通知、无模型回合），被选的独立路由照常服务，目标的另一私聊走普通路径。
  面板上的 suspended/fenced 是可见性优点，不是故障（A 线备选 `71bc1c3` 在同状态下面板无键，未取）。
- 目标私聊：新消息进入 Claude 路由（有 claim），不进普通终端。
- 停：非目标项目收发失败；出现第二条 Claude 路由或目标以外被围栏。

### 11. 回退

1. `orca plugin dev unload <stage>/candidate --json`；等 Main/Context 退出、`worker.lock` 释放、无 `-wal/-shm`。
   照实注记（合并树实测，R3）：卸载落在「刚认领、尚未准入」窗口内的来源（某条已认领、回执已返回 received 的
   来源，后台 turn 仍在 enroll、尚未准入；本机回执后约 300 ms 内关闭可复现）会被 executor 拒 `session_conflict`
   并围栏，计入 refusedBeforeStart，不服务、不可续，路由层 close 以 "Claude private-chat shutdown unconfirmed"
   拒绝；worker 层只记一行 `[Cingcing] 后台关闭未全部完成，请检查宿主连接。`（`src/main.mjs:487-488`），卸载照常
   完成；账本可见；owner 重发即可。这是设计 A（早期耐久回执）的既定关闭窗口行为（协调线裁定接受，R3(ii)）；
   切换窗口内 owner 不向该私聊发消息即可避免。
2. 归档：把候选目录改名为 `<stage>/retired-pilot-root`，原路径留 `cli.mjs` 桥。归档必须在 seal-rollback
   之前——`seal-rollback` 在 `verifyManifests` / `checkQuiescentHost`（`scripts/stage-owner-pilot.mjs:1571-1572`，
   只读）之后、`writerExclusion` 与任何写入之前先做 `retiredPluginRoot`（`:1573-1578`），对
   `<stage>/retired-pilot-root` 做归档身份 `identity()` 核对，归档未发生 = 原始 ENOENT 退出 1（零写、可重试）；
   归档目标名不得已存在（§4.5 操作要点同样适用）。
3. `node scripts/stage-owner-pilot.mjs seal-rollback <stage 目录>` → `<stage>/postpilot-backup/`
   与 `handoff.json`（`attempted:true`、`schema:6`）。停：写者未退出、账本被改。
   核对两库（`conversations.sqlite`、`managed-claude.sqlite`）的实际身份、只读完整性/结构与保留证据
   （Claude 行、sent/uncertain 处置），不只看文件大小。
   照实两点：seal-rollback 没有任何 git 调用（核的是清单、退出与账本，不是「候选发布树干净」）；
   从未启动的候选在生产站点 seal-rollback 以 `Unexpected owner enrollment` 拒（`:1624`）→
   **停，报告协调线**，`<stage>/rollback` 不可用。恢复 r13 的步骤（反归档 + load）在协调线确认后执行：
   先移走原路径上只剩 `cli.mjs` 的桥目录，把 `<p1-stage>/retired-prepilot-root` 改回 r13 原路径
   （核对目录身份；五文件 sha 由下一次 prepare 自动核对——`ordinaryR13Files`，`stage-owner-pilot.mjs:372-378`，
   比较 `:445-446`；人工核对用 r13 回执 `release-site.json` / `verified-baseline.json`，§4.0），
   `orca plugin dev load <r13 ordinary> --approve <指纹>`
   （§4.4 回退点；r13 原路径 load+approve 有真实先例，反归档本身从未实跑）；重新 prepare 用**新** stage
   目录（`:782`，旧 stage 保留）。P2 回退遇此情形同样只能回 r13（P1 候选带一次性 `candidate-attempt.json`，
   不能重载），r13 在已结清状态上的启动无实证 → 停、报告协调线，不自行恢复。
   `postpilot-backup/` 目录一经 `mkdirSync`（`:1606`）建立后若失败，重跑前先移除该目录（重跑撞原始 EEXIST）。
4. `orca plugin dev load <stage>/rollback --json` → `approval_required` → 操作者批准。
5. 回退入口守卫（`scripts/release/owner-pilot-fallback.mjs`）：loader、宿主、前任退出、归档、交接回执、
   审计、凭据日志、HOME；写者排他后打开同一账本。停：任一拒绝（拒绝不留锁、不写文件）。
   R3：Core 记录点名的 Claude 账本缺失 / 不可读 / 非库 / 原地截断 / 身份不符 → 拒绝，不静默采用（§6 R3）。
   整合 SHA 实测的拒绝（进程层，§10.4）：账本消失三形态 “Claude ledger evidence names no file” /
   “Fallback Claude ledger is gone while Core still records it”；选择文件越界
   “Fallback Claude selection is not attributable to the staged scope”。B 线在 `a95fa1a` 量到既有账本的
   “Fallback Claude ledger identity changed” / “…cannot be read as a database” / “…structure is not this route's ledger”
   / “Fallback Claude ledger lacks qualified evidence”，都在 `activatePlugin` 之前拒绝。
   整合 `82014e8`：seal-rollback 在原有资格核对之后，再对 Claude 账本做与 seal 相同的只读核对（Core `fixed` 且
   `fileId === sha(identity)`、无旁件、完整性、本路由结构；Core 记录在而文件不在 → “Claude ledger is gone while Core
   still records it”），通过后成对拷到 `postpilot-backup/managed-claude.sqlite`，`handoff.json` 单列 `claudeLedger`
   （同 seal；副本只作证据与受控恢复输入，回退入口仍只认实际文件，不做替换）。
   回退包激活后对来源的处置（实测，首站形态，§10.4）：残留选择文件只剩目标 → `claude_handover_without_route`，
   目标锚私聊围栏、owner 每进程收到一次通知；仍保留另一项目的独立路由 → 目标的路由被整体移除，
   目标新来源落普通路径（无围栏无通知，口径待裁定，§10.5）。
6. `node scripts/stage-owner-pilot.mjs reconcile <stage 目录>`：回退快照启动完成；Core 前缀核对
   （uncertain/sent 处置不变）、SQLite 行核对；输出 `{schema, sameFile, sourceIdsPreserved, postCutoverCoreMessages,
   handoffQueued, handoffUncertain, claudeLedger, claudeHandoversRetained}`。只读报告，不改任何状态。
   整合 `82014e8` 的双库对照（`claudeLedgerRetention`，隔离样本 `test/claude-ledger-retention.test.mjs`）：Core 的
   `claudeLedger` 记录与 seal-rollback 快照的深度相等；`ownerPilotClaudeHandover` 只增不减（封存时的决定是前缀）；
   实际 Claude 账本仍是封存时那个文件（identity；字节可因回退写者打开时的仅头部写而不同，只判行级），封存副本的
   sha256 未变、只读完整性 / 结构通过；副本里每一行 `claude_dm_sources` / `claude_fenced_sources` /
   `claude_withdrawn_turns` / `messages` / `tasks`（已知与未知回执）在实际账本里按主键仍在且非空列逐一相等。输出
   `claudeLedger: {sameFile, bytesUnchanged, claudeDmSources, claudeFencedSources, claudeWithdrawnTurns, claudeMessages,
   claudeTasks}` 与保留的决定数；没有账本的站点输出 `claudeLedger: null`，之后出现文件即拒绝
   （“Claude ledger appeared after the seal”）。

### 12. 回退后健康检查

- 原绑定：目标私聊的新来源——切换的 handover 仍生效时（Core 的 `ownerPilotClaudeHandover` 未撤回），
  残留选择文件不含目标则回退入口以 `claude_handover_without_route` 挂起围栏，owner 收到一次通知
  （“Claude 私聊路由已暂停（claude_handover_without_route）：…”，每进程一次），新来源不进任何终端；
  残留选择文件仍含另一项目的独立路由时，目标的路由被整体移除，目标新来源经 Orca CLI 送到原终端
  （普通路径，无围栏无通知——实测如此，口径待裁定，§10.5）；handover 已撤回则同为普通路径。
  已交接的旧来源与试运行指令（`/cingcing-pilot …`）在围栏期间不受影响。
- 回退后撤回 handover：账本里仍有不确定投递（uncertain）时产品拒绝撤回（`claude_handover_send_unconfirmed`
  / `claude_handover_drain_unconfirmed`），产品内没有对账命令，须按发布说明 §4 人工只读对账；
  在此之前目标锚私聊保持围栏。
- 未知投递：uncertain 保持 uncertain，不重发；只有能关联同一投递与目标的权威回执才可对账，
  UUID/时间/文案在远端不可见时维持未知、不改原状态。
- 旧去重：候选期间已认领的来源重投时不进普通路径。
- 其它项目照常；没有被误停的其它 Claude 路由。
- 账本对照按 §8.2 的口径：加载前 Claude 账本与停机快照字节级一致；运行后与重启后只判行级一致
  （变更页只有头部页是正常的，整库 sha 不同不算红）。整合 SHA 实测：Core 记录为 `fixed` 时回退入口的
  残留读取器只读打开 Claude 账本，激活前后字节一致（差异页 `[]`）；回退包一旦服务过新来源才只判行级
  （只增不删、身份不变、目标没有新 claim）。
- 重启回退包一次，以上各项仍成立。

## 5. 停止信号汇总

| 信号 | 判定 | 处置 |
|---|---|---|
| 候选无法启动 | 入口任一守卫拒绝；`candidate-attempt.json` 已存在 | 卸载候选；候选未写入前恢复 r13（归档已发生时须先反归档：先停、报告协调线，见 §4.11 第 3 步），已写入后用 `<stage>/rollback` |
| 原账本身份不符 | `Original Core/Context directory changed`、`Original ledger or restricted executable unavailable`、备份哈希不符 | 停，不启动任何包；报告 |
| 本轮目标以外有 Claude 绑定 | prepare 发现其它既有或历史可能有 claim 的 Claude 绑定且守卫不能保护（§4.1） | 拒绝本次配对发布并报告；其它普通项目不受影响 |
| Claude 账本异常 | 封存或回退加载前 `managed-claude.sqlite` 缺失 / 不可读 / 非库 / 原地截断 / 实际身份或只读完整性、结构与停机记录不符（§6 R3；不只看大小） | 不加载回退入口；停，报告 |
| 写者未退出 | `Original Main/Context exit unconfirmed`、锁仍在、lsof 有持有者 | 停；查清持有者，不强删锁 |
| 非目标项目收发失败 | 切换后任一活跃项目无同代连接或不能收发 | 进入回退 |
| 切换回执缺失 | 写者报已生效、stage 无回执 | 不重跑决定；只对账补发回执 |
| 宿主变化 | hostPid/runtimeId/app.asar/loader 与 site.json 不符 | 重新 prepare |

## 6. 发布工具缺口（交 A 线；C 线不改这些文件）

现网 1.4.280 + 普通前任 r13 下，发布器与入口在以下位置拒绝，需 A 线修复后 C 线再跑 §4。
门槛命名（协调线）：G1 = R1（+R2），G2 = R3；定义与判定见 §8.1。
状态（整合 `ca90e31`，逐项见各条首行与 §10.5）：P1–P3、R5 已由 A 线 `a95fa1a` 交付；R1、R2 已修并在
进程层转绿；R3 入口级已修（`a95fa1a`）、产品级已修（`0ca8944`）、D1 路径缺失的窄修已并入（`42b3392`，B9 复验另派，
本线未复验）；R4 只有重新 prepare 的形态已交付（`a95fa1a`），同一 stage 内丢回执的补写仍缺，C 线按协调线
`msg_537ae5ffa29a` 在补（§10.5）。以下正文保留 33bbd2e 时的缺口记录，作对照。

- P1（状态：已交付 `a95fa1a`，`scripts/release/owner-pilot-site.mjs:24-26` 增加 1.4.280 的 asar `d3176585…`
  pin；A 线在真实宿主上的只读 prepare 已通过该守卫，`loader-rehearsal-280/prepared.json`。本线的真实 loader
  隔离路径不经生成入口，不覆盖这一条）
  `scripts/release/owner-pilot-site.mjs:198-209` `assertHost`（修复前状态；现行 `owner-pilot-site.mjs:224-234`）：app.asar 只认 `a151f9da…`（R8 恢复/R9/R10）
  或 `0a779c1c…`；1.4.280 是 `d3176585…` → 所有生成入口与 prepare/verify/switch/record/seal/reconcile 报
  “Orca host/build changed since staging”。
- P2（状态：已交付 `a95fa1a`，`scripts/stage-owner-pilot.mjs:650`：前任为 `ordinaryR13` 时接受 1.4.280；修复前状态，现行 `stage-owner-pilot.mjs:976-980`）
  `scripts/stage-owner-pilot.mjs:547-549`（修复前状态；现行 `:976-980`）：`appVersion` 只认 1.4.278 / 1.4.267 → “Unexpected running publish host”。
- P3（状态：已交付 `a95fa1a`，面向普通前任 r13 的 prepare 动作；真实回执 `loader-rehearsal-280/prepared.json`）
  前任形态：非原子 v6 路径要求前任是 `owner-pilot-v5-r4/rollback`（`:340-342` “Expected the R4 ordinary v6 writer”）；
  现网 `r13-diagnostics-280/ordinary` 不被识别。需要一个面向普通前任的 prepare 动作，以
  `release-site.json` / `verified-baseline.json` 核对前任包。
- R1（状态：已交付 `a95fa1a`——`scripts/release/owner-pilot-fallback.mjs:156-185` `rollbackClaudeRouting` 按 Core
  记录点名的目标过滤残留选择文件，只剩目标时回退入口不组装任何 Claude 路由，handover 生效则
  `claude_handover_without_route` 围栏；进程层 R1 在整合 SHA 通过，§10.4）
  `scripts/release/owner-pilot-fallback.mjs:91`（修复前状态；R1 修复已交付 `a95fa1a`）：`legacy(host, { claudeSelectionFile: false })` 的 `legacy`
  是 `src/main.mjs:268-270` 的默认导出 `activate(orca)`，它调用 `activatePlugin(orca)`，第二参数被丢弃。
  实测：真实打包的正式回退入口对残留 `claude-routing.json` 仍为已回退目标重组路由并回复。
  最窄修复：回退入口 `import { activatePlugin }` 并调用 `activatePlugin(host, { claudeSelectionFile: false })`。
- R2（状态：已交付 `a95fa1a`——同一处保留其它项目的独立路由；两条 acceptance 用例在整合 SHA 转绿。
  遗留口径问题已裁定并交付：目标 handover 生效且保留独立路由时，目标的新来源原落普通路径，而 R1 形态是围栏 + 一次通知
  （`ca90e31` 实测，§10.4 第 7 条）；协调线 `msg_455adce786ee` 要求围栏，DeepSeek `33b1a4c`（`if (selection)` 分支在
  保留路由旁按记录组装 `suspendedClaudeRouting` 的目标围栏，`src/managed-claude-routing.mjs` 新增
  `composeManagedClaudeRouting`：两读取器 claim 取并、按项目分派 receive/status/unserved/withdraw、两账本都断言、
  一起关闭）并入整合 `2909659`；acceptance R2 改为断言围栏 + owner 一次通知 + 目标非锚私聊与第三项目普通（§10.1、§10.2 1c）。
  A 线同处的未提交写法（`fenceAnchorBeside`）比较后未取，理由见 §10.1）
  “无其它 Claude 路由误停”：整份禁用选择文件会连带停掉另一项目的独立路由。需按 Core 记录点名的
  切换目标过滤选择文件（只去掉本次切换的项目）；产品入口已证该形态可行（`test/claude-paired-rollback.test.mjs`
  「rollback scope …」）。验收：两条 `todo` 的 acceptance 用例转绿后去掉 `todo`。
  B 线复核（33bbd2e，进程内替身层，`msg_bf34924bc283`）：残留选择文件同时点名目标 p 与独立项目 q 时，
  形态①（现正式回退入口）两条路由都被重组（q 未被误停，但 p 被重组即 R1）；形态②（整份不读选择文件）
  q 的路由不再组装、q 的新来源落到普通路径（q 的 Claude 路由被整份停掉），q 的旧 claim 仍被拒。
  所以 R1 的最窄修复单独上线不满足“无其它 Claude 路由误停”，R1 与 R2 必须一起验收。
- R3（状态：入口级已交付 `a95fa1a`——`assertFallbackClaudeLedger` 在 Core 记录点名而账本缺失 / 身份不符 /
  不可读 / 非库 / 原地清空时拒绝，不留锁、不写文件、不服务；产品级已交付 `0ca8944`——原位清空的固定账本
  判 `claude_handover_ledger_damaged`，只围栏该路由、不初始化，B 线在 0ca8944 上独立 14/14，协调线
  `msg_f8203b57c28c`；D1 路径缺失的窄修已并入整合（`42b3392`：残留读取器先看 Core 记录，记录在而文件不在时按记录
  围栏点名的项目、路径上不新建任何文件；协调线 `msg_6de5e2799458`，B9 复验另派，本线未复验），未冻结；§10.4、§10.5）
  回退守卫不覆盖 `managed-claude.sqlite`：停机备份与 `assertBackup` 只含 Core 三文件；账本缺失时回退入口
  照常打开并把已认领来源当普通消息。冻结前必须通过（裁定 `msg_dd916876144b`）：丢库后曾认领来源落普通路径
  不是可接受限制。回退入口在 Core 记录点名 Claude 账本而路径上的文件缺失或身份不符时拒绝（或沿 record-only
  围栏点名项目）；seal 与 seal-rollback 均核对两库的实际身份、只读完整性/结构与保留证据，不只看文件大小。
  B 线补证（33bbd2e，进程内替身层，站点带 `claudeLedger` + `ownerPilotClaudeHandover` 记录）：
  - 记录在、账本缺失 / 同字节副本 / 路径上是目录 → 形态① 拒绝 `claude_handover_ledger_replaced` 且只围栏
    记录点名的项目（路径不被新建，副本字节与 inode 不变）；形态② `claude_handover_without_route`，
    只围栏 p 的锚会话。p 的私有来源全部忽略，q 走普通。不是整站拒绝。
  - 形态① 另有三处缺口：不可读（mode 000）→ 整站激活失败 “unable to open database file”；非库垃圾 →
    “file is not a database”；原 inode 原地截断为 0 字节 → 被静默采用并写出新库（331776 字节），
    已答复的旧来源重跑（模型请求 1→3）。形态② 三种情况都只围栏 p 的锚会话。
  - 交叉边界（已裁定 `msg_dd916876144b`）：账本缺失 / 被替换且残留选择文件点名非 handover 项目 q 时，p 由记录围栏，
    但 q 已答复的旧来源 `om_q1` 在普通路径被重跑。原因：`openManagedClaudeClaims` 在文件缺失时先返回
    null、不查 Core 记录（`src/managed-claude-routing.mjs:1272`），record-only 围栏只覆盖记录点名的
    项目（`src/main.mjs:678`、`:696-697`）。不写成可接受限制，按首站真实范围处理：prepare 证明只有本轮目标的
    Claude 绑定，发现其它可能有 claim 的绑定且守卫不能保护 → 拒绝本次配对发布并报告（§4.1、§8.1）；
    不给产品增加全局单项目限制。q 红例保留：A 的目标过滤能保护可信独立路由后，该反例才可通过。
  B 线的打包回退入口进程层（`a95fa1a` / `b69d47a`）已回报：既有账本五例与候选新建形态均在入口层拒绝；
  真实 loader 下的成对入口仍缺（§10.5）。
- R4（状态：`a95fa1a` 部分交付——候选派生时 handover 已生效（重新 prepare 的 stage）则不再做决定，只按 Core 记录与
  写者视图写回执（`decided:false`）；**同一 stage 内的补写已由本线交付 `82014e8`**（协调线 `msg_537ae5ffa29a`）：重跑本步
  核对站点 / 目标 / 代次 / 身份 / 记录后只补写 `decided:false`、`reissued:true`，不调用 decide、不重切，冲突即拒绝、不写
  文件（§9）。**补写的代次绑定为本轮修订**（协调线 `msg_eb64993842de` (b)）：单 `runtimeId` / 相同摘要分不出同一宿主里的
  不同候选启动；补写只对“面前的候选启动”做——启动的可信记录（`candidateGeneration`：尝试记录、已记录写者、站点、两个进程
  身份，启动时刻从 `ps lstart` 严格读出）+ 本 stage 在询问写者之前写下的授权 `claude-handover-intent.json`（同一次启动、
  同一 stage、同一组摘要）+ Core 记录的 `decidedAt` 不早于启动与授权。两个反例：同 runtimeId 另一次启动（授权或记录属于
  另一次启动 → `CLAUDE_HANDOVER_GENERATION`；回执属于另一次启动 → record-candidate `PILOT_START_UNAVAILABLE`）；同摘要但
  别阶段的决定（`decidedAt` 早于本次启动或早于授权 → `CLAUDE_HANDOVER_OTHER_STAGE`）。证明不成立不自动补写，Core 记录留给
  受控恢复（重新 prepare → 派生时已生效路径）；回执带 `generation`，修订前封存的 stage 须重新 prepare（§9）。
  样本 `test/claude-handover-switch-receipt.test.mjs` 3 条 + `test/claude-handover-switch.test.mjs` 的重跑断言（无证明 →
  `CLAUDE_HANDOVER_GENERATION`），先红后绿（§10.2 1d）；整合上 13 个发布层文件 108/107/0/1（§10.2 1c）。真实宿主上的丢回执
  补写演练仍缺（§10.5）。
  整合 `ca90e31` 时的缺口（`:980-981`、`claude-handover-proposal.mjs:204`，已被 `82014e8` 替换）：同一 stage 内决定之后
  回执丢失，重跑以 `owner_pilot_handover_in_effect` 拒绝，没有任何动作把回执写回；此后 record-candidate /
  observe-before-rollback 重跑以 `PILOT_START_UNAVAILABLE` 拒绝（seal-rollback 与回退入口不读回执；手册顺序里
  record-candidate 在切换之前已完成，不妨碍回退）。进程层那条用例原先自己构造补发回执验证受理，不经发布器动作；
  现在走发布器的纯函数（拒绝函数返回 null、条目取自 `claudeHandoverSwitchEntry`、decide 调用计数为 0），步骤本身
  仍因宿主绑定只能按位置钉接线。
  与产品 decide 幂等分开计（协调线 `msg_6cc8a2db7903`）：决定只由受信写者做一次，Core 记录已生效时写者拒绝第二次决定
  （产品用例 “a second decision while in effect” 在 c09668c 全套通过），发布器也不调用写者；这一层进程内没有缺口，
  缺的是真实宿主上双击 / 重试的一次实跑回执。
  发布器补丁 `82014e8` 已交（§9）；真实宿主实跑归 §10.5。
- R5（状态：已交付 `a95fa1a`——prepare 把 `connectedAtPrepare` 写入 `site.json`（`:688`），保护集合用于
  `:205`、`:739`（`requireObservedConnections(…, "handoff_connections_unrecovered")`）、`:947`、`:1223`、`:1239`；
  `test/cutover-connections.test.mjs` 在整合 SHA 6/6；A 线真实 prepare 已记 `connectedAtPrepare`（7 个，§4.3））
  连接保护未接入发布器：`scripts/release/cutover-connections.mjs` 已备好纯函数与三例演练。接线建议：
  prepare 把 `connectedAtPrepare` / `offlineAtPrepare` 写入 `site.json`；seal 已为 R7–R11 写
  `connectedBeforeStop`，普通前任也写；verify 与 record-candidate 调用
  `cutoverConnections({ roster: activeProjects, target: projectId, prepare, preStop, now })`，
  替代普通前任目前回退到的 `assertPilotConnections`（全体活跃项目必须 connected）。

## 7. 复跑清单

- [ ] 代码树 = 冻结 SHA（含 33bbd2e），工作树干净，`node_modules` 已按锁文件安装。
      （临时整合：`shuli/claude-release-integration` @ `82014e8`，未冻结，§10.1。）
- [ ] 发布层九个文件一起跑（命令见 §10.2）：ca90e31 上 `tests 83`、`pass 82`、`skipped 1`、`fail 0`
      （c09668c：80 / 79 / 1 / 0）；`82014e8` 上十二个发布层文件（九个 + proposal + ledger-retention）
      `tests 99`、`pass 98`、`skipped 1`、`fail 0`（§10.2 1b）。
- [ ] `CINGCING_OLD_ORDINARY_ROOT=… node --test test/claude-paired-fallback-entry.test.mjs`
      （整合 SHA：8 条 = 7 通过 + 1 跳过；设置该变量后旧 r13 普通包对照也跑，33bbd2e 时为 5 通过 + 2 todo）。
      该文件共用一个站点，必须整文件跑（第 1 条做首次激活，后面的用例依赖它）。
- [ ] A 线：真实 loader / 批准 / 1.4.281 宿主观测回执（1.4.281 上已由 2026-11-29 的 P1/P2 上线实跑提供：
      prepare / verify / unload / seal / load / approve / record-candidate / credential / switch 各实跑一次）。
      loader-rehearsal-280 的
      只读 prepare 与替身批准回执是 1.4.280 代证据，对现宿主不再计入（§0、§10.5 第 4 条）。已有（§10.5，
      均 1.4.280 代、不再计入）：A 线真实只读 prepare
      `loader-rehearsal-280/{site.json,prepared.json}`、A 线替身批准回执 `standin-approval.json`、本线真实
      loader 隔离路径（产品包 `main.mjs`，§10.2）。成对入口（候选 / 回退入口）在真实 loader 下的加载与拒绝已由
      B 线接手（lab 站点，`bundle-owner-pair.mjs`，`msg_63518de079de`）；真实 Core 的 prepare 与只读实站核对仍归本线 / D 线。
- [ ] B 线：同库回退与旧回执独立复验（进程层已回报 `a95fa1a` / `b69d47a` / `0ca8944`：既有账本五例、
      候选新建形态、坏账本 14/14；真实 loader 层待回报）。
- [ ] q 红例仍在（B 线 `om_q1`，§8.1）：未通过是预期；转绿只在 A 的目标过滤能保护可信独立路由之后。
- [ ] 计量口径（B 线进程层）：共享站点里旧来源重投换新 event id（账本保护按 message id）；“被服务”只认
      终端输入里“新消息”JSON 对象本身的文本，owner 提示词引用的聊天历史不算。
- [ ] 修复项定向用例：账本失配保护、排队消息（33bbd2e）各自的用例，由对应修复线给出。
- [ ] 一次完整预演：§4 的 0 → 12，在同一 SHA、同一隔离站点上连续执行，归档每步回执。
- [ ] 归档：候选与回退包摘要、宿主回执、账本对照（`reconcile` 输出）、本手册 §1 的测试输出。

## 8. 候选冻结条件与最终 SHA 验收项（D 线）

### 8.1 候选冻结条件（冻结 SHA 前必须满足；裁定 `msg_dd916876144b`，门槛按协调线命名 G1/G2）

- [ ] G1 “应用未按范围停用”（= R1 + R2）。状态（整合 `2909659`，§10.4）：A 线 `a95fa1a` 修复后，打包回退入口
      在进程层（替身宿主、首站形态）两条 acceptance 用例转绿——目标新来源不进 Claude 轮、旧 claim 仍拒、
      另一项目的独立路由保留；DeepSeek `33b1a4c` 并入后 R2 形态的目标新来源也围栏并通知一次（§10.2 1c）；
      冻结 SHA 上须复跑。原缺口：`owner-pilot-fallback.mjs:91` 传的
      `{claudeSelectionFile:false}` 被 `src/main.mjs:268-270` 默认导出丢弃。生产形态（候选靠选择文件装配、
      该文件残留）下回退不是“挂起”：旧 sent/uncertain 重投虽仍被账本拒绝（duplicate），锚私聊的新来源却继续
      跑 Claude 轮。门槛：回退后本轮目标的任何来源都不进 Claude 轮，可信独立路由不被误停（§8.2 两条
      acceptance 用例转绿）。
- [ ] G2 “坏账本触发整站失败/静默初始化”（= R3）。状态（整合 `ca90e31`）：入口级已修（`a95fa1a`，Core 记录
      点名的账本缺失 / 身份不符 / 不可读 / 非库 / 原地清空 → 入口拒绝）；产品级已修（`0ca8944`，原位清空的固定
      账本 → `claude_handover_ledger_damaged`，只围栏该路由），B 线独立 14/14；D1 路径缺失的窄修已并入
      （`42b3392`，B9 复验另派，本线未复验），冻结 SHA 上须复跑。原缺口：选择文件在时，mode 000 → 激活失败 “unable to open
      database file”（非 typed 拒绝，全站项目停）；非库垃圾 → “file is not a database”；原 inode 清空 →
      静默采纳为新库，旧已答复来源重跑。选择文件不在时三种坏文件都只围栏锚私聊（记录围栏），其它项目照常。
      门槛：丢库后曾认领来源落普通路径不是可接受限制；坏账本不得造成整站激活失败或静默初始化，须在入口
      加载前被拒绝且不留锁、不写文件，其它项目照常。产品线已接手（B 线 `msg_6acbd739cbc9`）。
- [ ] prepare 证明站点只存在本轮目标的 Claude 绑定（可信选择文件 + Core + 待保留状态）；发现其它既有或
      历史可能有 claim 的 Claude 绑定且守卫不能保护 → 拒绝本次配对发布并报告，其它普通项目不受影响。
      只是证据不足时的发布前置，不是产品的全局单项目限制。
- [ ] seal 与 seal-rollback 核对两库的实际身份、只读完整性/结构与保留证据，不只看文件大小。
      状态（整合 `ca90e31`）：seal 不核 Claude 账本；seal-rollback 只核实际身份与 Core 固定的 fileId；两处都不做只读
      完整性 / 结构核对与成对备份（postpilot-backup 只有 Core 三文件）；reconcile 只对照 Core，不核 `claudeLedger` /
      `ownerPilotClaudeHandover` 记录键与 Claude 账本行。**发布器补丁 `82014e8` 已补齐**（§4.6、§4.11、§10.2 1b：隔离
      样本 9 + 发布器接线按位置）；勾选仍等真实宿主 / 真实文件上的一次实跑（§10.5 第 4、11 项）。
- [ ] q 红例保留（`om_q1`，R3 交叉例，排在进程层用例最后）：只有 A 的目标过滤能保护可信独立路由时，
      才让它通过该反例。
- [x] （整合发现，§10.5）R2 形态的口径裁定：目标 handover 生效且残留选择文件仍含另一项目的独立路由时，
      回退后目标的新来源落普通路径（无围栏、无通知），R1 形态则是围栏 + owner 一次通知。协调线裁定
      （`msg_455adce786ee`）：要求围栏；DeepSeek `33b1a4c` 补“`if (selection)` 分支也按 handover 生效围栏目标”，
      并入整合 `2909659`，acceptance R2 在整合 SHA 转绿（§10.2 1c）。
- [ ] （整合发现，§10.5）候选新建账本的可封存前提写入 prepare 的证明：目标 = 锚项目且切换后 handover 生效
      （Core 固定记录）；否则 `seal-rollback` 以 “Rollback Claude ledger is not the file Core fixed” 拒绝，
      回退包无法封存。
- [ ] （整合发现，§10.5）回退后撤回 handover 的出口：账本有 uncertain 投递时产品拒绝撤回
      （`claude_handover_send_unconfirmed`），目标锚私聊持续围栏，只能按发布说明 §4 人工对账。冻结前确认
      运维接受这条路径（或产品补对账命令）。
- [ ] （整合发现，§10.5）真实 loader 下的成对入口（候选入口、回退入口的加载与拒绝）由 B 线在 lab 站点上做
      （`msg_63518de079de`，待回报）；1.4.280 上 prepare / verify / seal 已于 2026-11-29 10:03–10:11 实跑一次
      （restore-281.json）；1.4.281 上 P1/P2 已于 2026-11-29 实跑完成 prepare / verify / unload / seal / load /
      approve / record-candidate / credential / switch，seal-rollback / reconcile / close 仍缺；现有真实 loader
      证据只覆盖产品包 `main.mjs`（§10.2）。
- [ ] （整合发现，§10.5）正常路线的长回合行为：实际长回合可能触发 60 s WS 回调超时且连接不自动恢复（协调线
      `msg_6cc8a2db7903`，独立线在测）。冻结生产候选前必须确认；本线未测，不把它算进现有任何一项证据。
- [ ] （整合发现，§10.5）停机前的受信连接观测：生产连接在抖（17:20 prepare 7/9、18:03 探针 9/9、18:18 探针 6/9），
      停机时的受信观测是唯一准入依据（`cutover_target_unavailable`），不能沿用 prepare 时的观测（§4.3）。
- [ ] （整合发现，§10.5）既有账本形态（第二轮起 prepare 的 `claudeLedgerId` 为字符串）只有 A 线单元测试与 B 线覆盖，
      进程层没有 C 线复验；首站是候选新建形态，不受影响。

### 8.2 冻结 SHA 后的验收项

- [ ] 启动与退出可证：候选与回退各次启动只有一个已核验写者（`candidate-writer.json`、`worker.lock`）。
- [ ] 同一物理账本：Core `conversations.sqlite` 与 Claude `managed-claude.sqlite` 的文件身份（dev/ino/birthtime）前后一致。
- [ ] 旧来源无重复执行：候选期间已认领的 sent / uncertain 来源重投不进普通路径。
- [ ] 未知投递不重发：uncertain 行与回执逐行不变；对账只凭可关联的权威回执。
- [ ] 其它项目维持服务：保护集合全部恢复；启动前已离线项目单列可见。
- [ ] 回退可实际执行：`<stage>/rollback` 启动、普通写入、重启后旧去重仍在；r13 不作回退目标。
- [ ] G1 / G2 在冻结 SHA 的打包入口上复现结论：R1、R2 的两条 acceptance 用例转绿；G2 的三种坏账本为
      typed 拒绝、不静默初始化（§8.1）。
- [ ] Claude 账本守卫先于入口：seal / seal-rollback 与回退加载前核对 `managed-claude.sqlite` 存在、可读、
      是库，实际身份（dev/ino/birthtime）与停机记录一致，只读完整性/结构检查通过，两库保留证据齐全
      （大小只是辅助，不单独作数）；§6 R3 的三处形态①缺口（不可读 / 非库 / 原地截断）在入口加载前被拒绝
      并给出停止信号，而不是由入口静默采用或整站崩溃。
      基线（与 B 线一致，`msg_7bad7996c0c4`）：Claude 账本的内容基线 = 候选完整退出后的停机快照（回退入口
      加载前取；首站 seal 时生产尚无此库，没有 seal 备份可比，§4.0）；Core 账本的基线 = seal 备份（保留）
      与 seal-rollback 快照（身份）。
      加载前（发布器守卫）：Claude 账本与停机快照字节级一致（整库 sha）且身份相同；Core 账本身份相同。
      运行后与重启后只判行级一致：Claude 账本身份相同（dev/ino/birthtimeNs）、全部表逐行差为空、变更页只有
      头部页（可写重开会改第 1 页偏移 27、95 的两个计数器字节，整库 sha 必然不同，不作判定）；Core 账本
      身份相同、全表“只增不删”（候选时代的行一条不少）；`state.json` 四个记录键（`claudeLedger` /
      `ownerPilotClaudeHandover` / `ownerPilotLedger` / `managedRuntimeRoutes`）深度相等。
      只读完整性/结构检查只证结构合法；结构合法的原地改写另列为信任边界，不算内容证明。
- [ ] `site.json` 记有 prepare 的 Claude 绑定证明：站点只有本轮目标的绑定；q 红例按 §8.1 处理。

## 9. 仍缺真实宿主证据的步骤

- 真实 loader 对候选/回退**入口**的加载与拒绝（本手册只有替身与静态结论）。已有的真实 loader 证据只到
  产品包 `main.mjs`（§10.2：整合 SHA 的产品构建 → r13 普通包 → 整合 SHA，隔离 HOME、监听仅回环；不是网络沙箱）。
- `orca plugin dev load/unload`、`approval_required` 与 `--approve` 的真实回执（操作者动作）。已有：A 线
  替身批准回执 `loader-rehearsal-280/standin-approval.json`（`load-unapproved-A` 退出 0 “already-approved”、
  `load-same-bytes-different-dir` 退出 3 `approval_required`、指纹 `ap1-bff650c0…`）；本线未运行任何批准动作。
- 1.4.280 上 prepare / verify / seal 已于 2026-11-29 10:03–10:11 实跑一次（restore-281.json）；1.4.281 上
  P1/P2 已于 2026-11-29 实跑完成 prepare / verify / unload / seal / load / approve / record-candidate /
  credential / switch，seal-rollback / reconcile / close 仍缺。
- 生产九个活跃项目的真实连接恢复观测（隔离环境只有纸面站点）。已知事实：A 线 prepare 时 7/9 连接，
  目标当时未连接（§4.3）；隔离运行在假凭据下 9 个活跃、0 个连接。

## 10. 临时整合证据（`ca90e31`，未冻结）

全部在隔离环境执行：不注册插件到宿主、不触飞书、不触生产站点；对生产与真实宿主只做过只读核对。
分支 `shuli/claude-release-integration`（未推送），工作树 `claude-release-rehearsal`。

### 10.1 组成

| 来源 | 提交 | 内容 |
|---|---|---|
| 产品线 | `663aca2` → `0ca8944`（坏账本修复；B 线独立 14/14，协调线 `msg_f8203b57c28c`）→ `42b3392`（D1 路径缺失窄修：残留读取器先看 Core 记录；协调线 `msg_6de5e2799458`，B9 复验另派） | `src/`、产品测试、发布说明 |
| A 线发布层 | `0c405f7`、`aa62cda`、`dfeaaf1`、`276d038`、`a95fa1a`（合并提交 `a9a8c9a`） | `scripts/stage-owner-pilot.mjs`、`scripts/release/*`、发布层测试 |
| C 线 | `adc2b76`（合并提交 `b69d47a`）、`482b791`、`4bdcfa3`、`82014e8`、`00ae79a` | 本手册、`scripts/release/cutover-connections.mjs`、`scripts/verify-claude-paired-rollback.mjs`、`test/claude-paired-fallback-entry.test.mjs`；`82014e8` 发布器补丁（协调线 `msg_537ae5ffa29a`）：`scripts/stage-owner-pilot.mjs`、`scripts/release/claude-handover-proposal.mjs`、新模块 `scripts/release/claude-ledger-retention.mjs`、`test/claude-handover-switch-receipt.test.mjs`、`test/claude-handover-switch.test.mjs`、新样本 `test/claude-ledger-retention.test.mjs`——不动 A 线入口文件（`owner-pilot-fallback.mjs` / `owner-pilot-entry.mjs` / `owner-pilot-site.mjs`）与 `src/` |
| DeepSeek R2 | `33b1a4c`（基于 `ca90e31`，协调线 `msg_455adce786ee`） | 保留独立路由时按 handover 生效围栏目标：`src/main.mjs`（`anchorHandedOver` 一次求值；`if (selection)` 且选择文件不含目标时 `composeManagedClaudeRouting`，`claudeRoutingStatus` 记 `suspended` / `claude_handover_without_route`；账本拒绝分支把目标并入 `named`）、`src/managed-claude-routing.mjs`（新导出 `composeManagedClaudeRouting`）、新 `test/claude-route-composition.test.mjs`（2）、`test/claude-paired-fallback-entry.test.mjs`（acceptance R2 改断言，加第三项目 `r`）、`test/owner-pilot-pair-bundle.test.mjs`（按位置钉新形态） |
| 合并 | `c09668c`（“Merge commit '0ca8944'”）、`ca90e31`（“Merge commit '42b3392'”）、`2909659`（“Merge commit '33b1a4c'”）；当前 HEAD `2909659`（= `ca90e31` + `4bdcfa3` + `82014e8` + `00ae79a` + `33b1a4c`） | `c09668c` 唯一自动合并的文件是 `test/owner-pilot-pair-bundle.test.mjs`（取 0ca8944 的正则）；`ca90e31` 无冲突、无自动合并；`2909659` 无冲突、无自动合并（`33b1a4c` 的 5 个文件与本线两个补丁提交互不相交） |
| 关闭入口合入（task_33f3ee980202 + A1 修复合入 task_78d50cae0ada；独立 Opus 复核并行、结论前不冻结） | `65f908a`（产品关闭入口 `7aedfad`（基于 `42b3392`）的临时合并，`--no-ff`，无冲突）+ `697ce02`（受信关闭接线窄修 + 新样本）+ `4445633`（A1 修复：产品线 `acaa7da` 的 cherry-pick，parent `d164ba7`，自动合并 `src/main.mjs` 无冲突；`9ee3577` 的 seam 内容 = 已在先的 `697ce02`，不重复合两份） | `65f908a`：`src/` 五个文件、`src/managed-owner-pilot-contract.mjs`、`src/owner-pilot-successor-ledger.mjs`、新 `test/retired-owner-tail-close.test.mjs`；`697ce02`：`src/main.mjs` 一处调用点（绑定 authority 身份）+ 新 `test/retired-tail-close-settlement.test.mjs`；`4445633`：`src/main.mjs`（事务草稿按值重核 + 拒绝 outcome 化、no-write 提交后抛 + 已结清幂等）、`src/managed-owner-pilot-contract.mjs`（授权钉死消息 id，去唯一性扫描）、新 `test/retired-owner-tail-close-review.test.mjs` + `test/fixtures/retired-tail-close-{helpers,peer}.mjs`、`test/retired-owner-tail-close.test.mjs` 适配；证据见 §10.2 1f/1g、余项见 §10.5 第 15 条 |
| 站点钉定合入 + 接线（task_150f19ee3912；Opus 定向复核 7a78578 通过无阻断——协调线 `msg_555a0b8ee24e`） | `e2992b1`（产品 A4 站点钉定 `7a78578` 的临时合并，`--no-ff`）+ `824daa0`（接线：prepare 只读推导 + 入口透传 + W 样本 + 只结清包预演）+ `126e7d5`（Opus 28 例 review suite + peer 原样拷贝交叉跑，产品 site-pin C1/C2 适配新 peer 合同） | `e2992b1`：`src/main.mjs` 4 个冲突块逐 hunk 解决（全取 site-pin 侧：路由查 `site.activationId`、草稿重核加 ownerId/chatId 与 site 三 id、midflight 比较 site 形、reconcile 输入 `{authorizationMessageId: site.messageId}`）+ 组装校验（`ownerPilotSettlementSite` 进 allow-list，`pilotShape` 七字段 + `pilotId` 全值，仅与 ownerStartup 同在）+ `test/retired-owner-tail-close-site-pin.test.mjs`（A1/A2/B1/C1/C2）；**第一次合入 `b688697` 作废**：对 `src/main.mjs` 用了 `git checkout --theirs`（整文件取侧，不只冲突块），悄悄回退了本线 33b1a4c 围栏——被 acceptance R2 稳定红（20.5 s，单独复跑仍红）抓到、`git diff HEAD 7a78578 -- src/main.mjs` 为空证实，reset 后重做；教训：三方合并只许 hunk 级手解，`--theirs/--ours` 只用于整文件取侧明确的 add/add；`824daa0`：新 `scripts/release/owner-pilot-settlement-site.mjs`（`ownerPilotSettlementSite({state, projectId, ledgerFile, messageId})`：钉死 staged 已验证消息 id 及其原 Feishu id、启用中的续期尾 activation、`pilotLedgerFileId(ledgerFile)` 物理身份、账本自身 owner/chat——全只读、不扫消息、不读 `ownerPilotSettlement`）、`scripts/stage-owner-pilot.mjs`（`--owner-settlement-message-id` + 推导 + site 记录携带）、`scripts/release/owner-pilot-entry.mjs`（A 的入口文件，按本任务协调指令接线——原“不动 A 线入口文件”规则由该指令取代，一行 spread）、新 `test/claude-release-settlement-site.test.mjs`（W1 接线源断言/W2 七字段冻结/W3 钉 staged id 拒最新同文副本与字节副本库/W4 阶段顺序无环）、新 `scripts/verify-settlement-site-package.mjs`（合成七字段站点的只结清包预演）；`126e7d5`：`test/retired-owner-tail-close-review.test.mjs` + `test/fixtures/retired-tail-close-peer.mjs` 按协调线原样覆盖为 Opus 扩展版（28 例：window/oldid/statepin/pinledger/otherledger/mutate/feishudrift），产品 suite C1/C2 适配（oldid 为反例合成、unpinned 新证据形、launcher 改发 `{scenario}`）；当前 HEAD `126e7d5`（证据见 §10.2 1h、余项见 §10.5 第 16 条） |
| 真实站点只结清预演 + P2 有界尝试（task_a001e6062568；裁定 `msg_c47404ec91c3` / `msg_35f4acb9d670` / `msg_869a2e120c3d`；手册提交 `7e106ed` 在前） | `d945ae3`（新 `scripts/verify-settlement-site-real.mjs` 预演驱动 + `scripts/fixtures/installed-loader-client.mjs` 加性 `wrap` 参数 + 证据样本 `scripts/fixtures/verify-settlement-site-real-evidence.json`）+ 本手册提交 | 不动 `src/` 与发布层九文件；两个站点 = 生产 state 目录五文件的 0700 私有副本（control 未改 / re-anchored 仅改 `ownerPilotLedger.ledgerFileId`），真实 build + 真实 bundler + 真实已安装 loader + 真实 close handler；P2 有界尝试 = 第三份副本落真实 reconcile 产物后跑真实 `prepare-after-r13-diagnostics`；生产只 lstat、SQLite 从不开生产文件、副本用后即删、非回环远端 0 条；证据见 §10.2 1i、余项见 §10.5 第 17 条，当前 HEAD = `d945ae3` + 本手册提交 |

核对内容（已执行，结果如注释）：

```sh
cd /Users/shuli/orca/workspaces/Cingcing/claude-release-rehearsal
git rev-parse HEAD                              # 2909659（合并 33b1a4c；手册再次提交后为新的 docs 提交）
git status --short                              # 空
git diff --stat 42b3392 2909659 -- src/         # 33b1a4c 的两个文件：src/main.mjs（34）、src/managed-claude-routing.mjs（67）；+97/-4
git diff --stat a95fa1a ca90e31 -- scripts/     # 只多 C 线两个脚本（cutover-connections.mjs、verify-claude-paired-rollback.mjs）
git diff --stat ca90e31 82014e8                 # 7 个文件：手册、claude-handover-proposal.mjs、claude-ledger-retention.mjs（新）、
                                                # stage-owner-pilot.mjs、两个 handover-switch 测试、claude-ledger-retention.test.mjs（新）
git diff --stat 00ae79a 2909659                 # 恰为 33b1a4c 的 5 个文件（+291/-21）
```

三次合并都没有冲突。`42b3392` 的 B9 独立复验由协调线另派（已通过，`msg_da05e000d5db`）；`33b1a4c` 的正式 acceptance R2
由协调线在回环本机执行（`msg_455adce786ee`：p 锚围栏、旧 claim 拒、q Claude 1 回合、第三项目普通；协调侧当时仍在等夹具退出，
未宣称全套通过）。本节不是冻结 SHA 的证据；冻结后全部复跑。

**R2 两版比较与取舍**（协调线 `msg_455adce786ee`：“与原 Claude 未提交改动比较，仅选一版”）。取 DeepSeek `33b1a4c`；
A 线在 `r280-loader-rehearsal` 工作树里的未提交写法（`src/main.mjs` 的 `fenceAnchorBeside(composed, claude, anchorProject)`，
只读查看，未改动）未取。两处在组装时是否加围栏的触发条件相同（锚项目 handover 生效且选择文件不含它），差别在：

| 方面 | DeepSeek `33b1a4c`（已取） | A 线未提交 `fenceAnchorBeside` |
|---|---|---|
| 围栏本体 | 复用 `suspendedClaudeRouting`：与 R1（无选择文件）分支同一套 claims / receive / status / withdraw / close，`occupied` 每次问记录 | 自写包装：`recordHolds()` 每次问记录，只按记录围栏（记录结束即放开，不看残留）——与 R1 分支的语义不同 |
| 旧 claim 去重 | 两读取器取并 | `composed.claims` 已含 `hasClaudeSource`（同一账本），去重也在 |
| 面板可见 | `claudeRoutingStatus = suspended / claude_handover_without_route` → 快照 `ownerPilotClaudeRouting` 显示围栏（同 R1） | 不改 `claudeRoutingStatus`（仍是 `composed`）→ `!atomic` 快照不带 `ownerPilotClaudeRouting`，围栏在面板上不可见 |
| `takeResidual` | 未透出（`src/main.mjs:1477` 的撤回换路由只在 atomic 实例的 handler 里，非 atomic 入口不走） | 透出 composed 的 |
| 样本 | 单元 2 条（`test/claude-route-composition.test.mjs`）、acceptance R2 改断言、pair-bundle 按位置钉新形态；协调线正式 acceptance 业务断言通过 | 无测试改动、未提交；`ca90e31` 的 acceptance R2（断言“目标新来源落普通路径”）在它上面会红而未改 |

### 10.2 可执行命令与结果

```sh
# 1) 发布层九个文件（整合 SHA）
node --test --test-reporter=tap \
  test/claude-handover-switch-receipt.test.mjs test/claude-handover-window.test.mjs \
  test/claude-ledger-identity.test.mjs test/claude-paired-fallback-entry.test.mjs \
  test/claude-paired-rollback.test.mjs test/claude-routing-entry.test.mjs \
  test/cutover-connections.test.mjs test/owner-pilot-pair-bundle.test.mjs \
  test/owner-pilot-v6-fallback.test.mjs
# ca90e31：tests 83 / pass 82 / fail 0 / skipped 1 / todo 0，178 s（42b3392 带进 3 条）
# c09668c：tests 80 / pass 79 / fail 0 / skipped 1 / todo 0，144 s
#   按文件（c09668c）：switch-receipt 1、handover-window 15、ledger-identity 13、paired-fallback-entry 8（7 + 1 跳过）、
#   paired-rollback 5、routing-entry 20、cutover-connections 6、pair-bundle 3、v6-fallback 9
#   跳过的是旧 r13 普通包对照（需 CINGCING_OLD_ORDINARY_ROOT；该包已取消作回退目标，§3）

# 1b) 发布器补丁 82014e8：发布层十二个文件（九个 + claude-handover-proposal + claude-ledger-retention）
node --test --test-reporter=tap \
  test/claude-handover-proposal.test.mjs test/claude-handover-switch-receipt.test.mjs \
  test/claude-handover-switch.test.mjs test/claude-handover-window.test.mjs \
  test/claude-ledger-identity.test.mjs test/claude-ledger-retention.test.mjs \
  test/claude-paired-fallback-entry.test.mjs test/claude-paired-rollback.test.mjs \
  test/claude-routing-entry.test.mjs test/cutover-connections.test.mjs \
  test/owner-pilot-pair-bundle.test.mjs test/owner-pilot-v6-fallback.test.mjs
# 82014e8：tests 99 / pass 98 / fail 0 / skipped 1 / todo 0，180 s
#   新增：claude-ledger-retention 9（只读核对 1、seal 1、seal-rollback 1、成对备份 1、对账保留 3、无账本站点 1、发布器接线 1）、
#   switch-receipt 由 1 变 2（进程层补写 + 发布器接线按位置）；改断言：switch 第 3 条里“重跑”由拒绝改为可补写
#   先红后绿：改样本未改代码时 5 条中 2 条红（switch-receipt 文件级：缺 claudeHandoverSwitchEntry 导出；
#   switch：:204 owner_pilot_handover_in_effect），改后 15/15（三文件）；最后两处小改（seal-rollback 无条件调用
#   claudeLedgerAt、handoff 无 claudeLedger 键即拒绝）后 claude-ledger-retention 9/9
#   全套未在 82014e8 上重跑：补丁只动 scripts/ 与发布层测试，产品测试不导入这些文件；冻结后在冻结 SHA 全套复跑

# 1c) 合并 DeepSeek R2（2909659）：十二个发布层文件 + 新的 claude-route-composition
node --test --test-reporter=tap \
  test/claude-handover-proposal.test.mjs test/claude-handover-switch-receipt.test.mjs \
  test/claude-handover-switch.test.mjs test/claude-handover-window.test.mjs \
  test/claude-ledger-identity.test.mjs test/claude-ledger-retention.test.mjs \
  test/claude-paired-fallback-entry.test.mjs test/claude-paired-rollback.test.mjs \
  test/claude-route-composition.test.mjs test/claude-routing-entry.test.mjs \
  test/cutover-connections.test.mjs test/owner-pilot-pair-bundle.test.mjs \
  test/owner-pilot-v6-fallback.test.mjs
# 2909659：tests 101 / pass 100 / fail 0 / skipped 1 / todo 0，177 s（exit=0）
#   = 1b 的 99 条 + claude-route-composition 2 条；test/claude-paired-fallback-entry.test.mjs 整文件通过（8 条：
#   7 通过 + 1 跳过），其中 acceptance R2 按 33b1a4c 的新断言：目标锚私聊新来源围栏、owner 收到恰好一次
#   claude_handover_without_route 通知、q 1 次 Claude 回合并回复、目标非锚私聊与第三项目 r 普通发送、
#   旧 claim（om_rb1）与新锚来源（om_rb6）都不进普通写入、outbound 恰好 +2。本机这次进程正常退出（exit=0），
#   协调侧那次“仍等夹具退出”未在这里复现。
#   33b1a4c 动了 src/，产品测试的导入图受影响，所以全套另在 2909659 的独立工作树里跑（结果见本节末尾）

# 1d) 协调线 msg_eb64993842de 的两处修订（8350c92 之上，只动 scripts/release 与发布层测试；生产不动）
#   (a) 双库保留对照按真实主键整行（含 NULL）：test/claude-ledger-retention.test.mjs 9 → 15 条
#       未打补丁的对照函数上：tests 15 / pass 7 / fail 8（整表计数、跨表联表、按主键整行三条红）
#       打补丁后：tests 15 / pass 15 / fail 0。产品自己的 forward transition 之外一律拒绝：
#       sent / uncertain 投递冻结（删除、改状态、改 external id、NULL 变值都拒）；每个 transition 单列一条样本
#       （含 endTurn 的 interrupted：managed-conversation-executor.mjs:545 → #terminal，旧规则上红、新规则上绿）。
#   (b) 回执补写绑定候选本次启动（§6 R4、§9）：test/claude-handover-switch-receipt.test.mjs 2 → 3 条
#       旧模块（HEAD 的 claude-handover-proposal.mjs + 四个空导出桩）+ 旧步骤（HEAD 的 stage-owner-pilot.mjs）上：
#       tests 3 / pass 0 / fail 3（补写无证明放行、启动时刻读不出、步骤缺 TZ/代次/授权接线）
#       打补丁后：tests 3 / pass 3 / fail 0；四个文件（proposal / switch-receipt / switch / retention）24/24；
#       test/claude-handover-switch.test.mjs 的重跑断言改为 CLAUDE_HANDOVER_GENERATION（无证明不补写，受控恢复）。
node --test test/claude-handover-switch-receipt.test.mjs test/claude-handover-switch.test.mjs \
  test/claude-handover-proposal.test.mjs test/claude-ledger-retention.test.mjs      # tests 24 / pass 24 / fail 0
node --test --test-reporter=tap <1c 的 13 个文件>                                      # tests 108 / pass 107 / fail 0 / skipped 1，177 s（exit=0）
#   = 1c 的 101 条 + retention 6 条 + receipt 1 条。全套未在修订后重跑：补丁只动 scripts/ 与发布层测试，
#   产品测试不导入这些文件；冻结后在冻结 SHA 全套复跑。

# 1e) 结清链感知（§10.5 第 14 条裁定 msg_ec824906991e、msg_e718ff63291d）+ 检查点 039176c 证据复核
#   （只动 scripts/release/pilot-settlement.mjs 与 test/pilot-settlement.test.mjs；生产不动）
#   先复核不重跑：039176c 的两项证据在本树原样复现——四个文件（proposal / switch-receipt / switch / retention）
#   tests 24 / pass 24 / fail 0；1c 的 13 个发布层文件 tests 108 / pass 107 / fail 0 / skipped 1（exit=0）。
#   链感知：test/pilot-settlement.test.mjs 4 → 7 条。未打补丁（单路由形态）上 3 条新样本全红
#   （六链全关的绿例被 PILOT_ROUTE_OPEN 拒）；打补丁后 7/7。回归：1c 的 13 文件 + settlement +
#   assertAtomicPilotStopped 的消费者（atomic-predecessor、claude-handover-entry、claude-handover、recovery）
#   共 18 文件：tests 127 / pass 126 / fail 0 / skipped 1，177 s（exit=0）。
#   检查点待办里的“修订后真实 loader 隔离路径”补跑（bundle 只含 src/ 产物，scripts/-only 补丁不改包内容；
#   本树 src 与 2909659 相同，上次隔离路径停在 ca90e31 构建，33b1a4c 动了 src 后未量过）：
CINGCING_BUILD_DIR=/private/tmp/cingcing-integ-lab/build-candidate-039176c-chain node scripts/build.mjs   # exit 0
node scripts/release/loader-boundary-rehearsal.mjs probe /private/tmp/cingcing-integ-lab/probe-039176c-chain.json
node scripts/release/loader-boundary-rehearsal.mjs isolated /private/tmp/cingcing-integ-lab \
  /private/tmp/cingcing-integ-lab/build-candidate-039176c-chain \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/ordinary \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/offline \
  /private/tmp/cingcing-integ-lab/isolated-039176c-chain.json
#   末行 ISOLATED OK（exit 0）。同一宿主前后不变（1.4.280，runtimeId 871c7b4a…，loader 3d2b34dc…、asar d3176585…）；
#   candidate → rollback → candidate 三次 startup complete、第二实例拒（“另一个 Cingcing 实例正在运行。”）、
#   退出释放锁、Core/SQLite 事实五项 retained 全真、SQLite 仅第 1 页变化（仅头部写）、离线源 sourceUnchanged=true；
#   探针 gap1–3 pin 成立，实站连接 7/9（与 §10.5 第 7 条的连接抖动一致）。
#   报告 sha256  probe-039176c-chain.json aa3c7c8c14b0775b3b66d57b234d9a09255ce4b6c4bf1f389986c83288d0796c
#               isolated-039176c-chain.json de1ccb2cbc70027ac333f68c5dc1687bbd143e13bf98220738a7a2af7c2a9ffb
#   全套仍未在本树重跑（协调线指示不重复已过全套；补丁与样本不进 bundle）；真实宿主上的丢回执补写演练、
#   seal / seal-rollback / reconcile 实跑仍缺（§10.5 第 4、10、11 条不变）。

# 1f) 产品关闭入口 7aedfad 临时合入整合线，与链感知结清（1e）在同一真实 v6 六段隔离夹具上对照
#   （协调线 task_33f3ee980202：只跑关闭后到 prepare 校验的关键链；复用已有证据，不重跑真实 ST、
#   不启新试点、不动生产；独立 Opus 复核并行，结论前不冻结）
git merge --no-ff 7aedfad    # 65f908a，无冲突（7aedfad 基于 42b3392，动 src/ 与自己的测试）
#   同一夹具 = 7aedfad 自己的 joined 夹具（chainLedger + coreState，生产真实形态）：五段 closed、
#   第三段是“原未知”（dispatch d3 = provider_unavailable，released session s3、uncertain turn mt3、
#   accepted receipt ar3、physical-stop 回执、task t3 uncertain），尾段 enabled login-renewal 以
#   auth_grant_deadline 收尾，五条 link 的 evidence = inspector 自己派生的 predecessor 摘要链。
#   （结清样本 1e 里 link evidence 用 evd_i 桩、dispatch 码一律 store_unavailable——那是合同构造，
#   不是真实形态；真实形态只有 inspectPredecessor 这条链认。）
#   关键链（新样本 test/retired-tail-close-settlement.test.mjs，一条穿全缝）：
#   关闭前 prepare 红 PILOT_ROUTE_OPEN（链尾 enabled 保持红例）；锚身份换常量红 PILOT_LEDGER_IDENTITY；
#   受信关闭（store.inspectRetiredOwnerPilot 只在自有文件身份下交出全链 → reconcileRetiredOwnerTail）后
#   prepare 绿 settled（facts schema 6 / 物理 ledgerFileId / e0 / revoked），账本逐字节不变，
#   原未知整行保留（mt3、ar3 + physical-stop、d3 provider_unavailable、t3、s3 released）。
#   三文件 23/23（seam 1 + tail-close 15 + settlement 7，exit 0）。
#   契约对照结论：两补丁实质一致——successor link 同查 predecessor / original_approval(=深度0试点批准) /
#   owner_source 三元组；Core 给 login-renewal 路由记 costApprovalId=independentApproval（main.mjs:4162），
#   过 closedOwnerPredecessor 的独立分支（链尾只会作 successor 出现，曾疑不符、实核无误）；发布层查证是
#   产品查证的严格子集（不查 evidence 摘要链、不查各段合格失败码、不限恰六段——恰六/恰五操作是产品侧硬性）。
#   发现的唯一真缺口在 7aedfad 自己的接线，先红后绿：确切字段 = close-owner-pilot 输入的 ledgerFileId——
#   pilotShape（managed-pilot-profile.mjs:14）要求键数恰等，三字段输入（projectId/activationId/
#   authorizationMessageId）永远带不上它，而 reconcileRetiredOwnerTail（contract.mjs:249）要求它 →
#   每次受信关闭都在事务内抛 Error("Retired owner tail unavailable")、原样回滚（单测直调带第四键全绿，
#   掩盖了接线）。最窄修法 = 调用点绑定 authority 派生的身份：main.mjs 改传 { ...input, ledgerFileId }
#   （697ce02，入口三字段协议不动，绑定的是 Core 自己核过的身份，比信调用方更强）。
#   临时包真实 loader：build-candidate-tail-close 构建成功（bundle 含 7aedfad 的 src + 修复）；
node scripts/release/loader-boundary-rehearsal.mjs probe /private/tmp/cingcing-integ-lab/probe-tail-close.json
node scripts/release/loader-boundary-rehearsal.mjs isolated /private/tmp/cingcing-integ-lab \
  /private/tmp/cingcing-integ-lab/build-candidate-tail-close \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/ordinary \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/offline \
  /private/tmp/cingcing-integ-lab/isolated-tail-close.json
#   ISOLATED OK（exit 0）：candidate → rollback → candidate 三次 startup complete、第二实例拒、退出释放锁、
#   retained 全真、SQLite 仅第 1 页（仅头部写）、离线源 sourceUnchanged=true、宿主前后不变
#   （1.4.280，runtimeId 871c7b4a…）；探针 gap1–3 pin 成立，实站连接 4/9（连接抖动口径同 §10.5 第 7 条）。
#   报告 sha256  probe-tail-close.json    4c3371eeb150f1af0e0454706298722086286a2706a365845eafbc6afb75889e
#               isolated-tail-close.json f267ccac081576d341fafe9b664de90b509c029cbff2766ab281c85488e3860f
#   未测照实：受信 closeRetiredOwnerPilot 本体从未在真实宿主上跑过（没有测试能拉起宿主绑定的原子插件，
#   样本只到合同缝）；真实 ST 未重跑、全套未在本树重跑（均按协调线指示）；真实锚项目的账本行仍未读过
#   （§10.5 第 14 条前提不变，生产六行逐行绑定未证）；结清/封存/对照在真实宿主的实跑仍缺（第 4、10、11 条）；
#   独立 Opus 复核并行未出结论——65f908a + 697ce02 保持临时、不冻结；生产未动，未启新试点。

# 1g) A1 修复合入（协调线 task_78d50cae0ada）：Opus 复核在 7aedfad/697ce02 上钉死的真入口阻断已由产品线
#   acaa7da 修复。A1 解剖：Store.snapshot() 与 transact 的草稿是两次 structuredClone，修复前的 `!==`
#   跨克隆重核永真失败 → 每次真实 close 都在事务内抛 Error("Retired owner tail unavailable")、原样回滚，
#   且写门（plugin-write-gate runWrite）对任一 rejected write 永久置 failed → 后续写入全被误报
#   writer_cleanup_unconfirmed、其他入口 atomic_cleanup_unconfirmed、close 保留 owner_cleanup_unconfirmed。
#   修复内容（= 9ee3577..acaa7da，seam 部分等价于本线已有的 697ce02，不重复合两份）：
git cherry-pick acaa7da    # → 4445633（parent d164ba7），自动合并 src/main.mjs，无冲突；
#   合同文件改动与 5a88374 的链查证零交叠（本线该文件在 cherry-pick 前与 7aedfad 完全相同）。C 线发布对照
#   与文档全保留。要点：closeRetiredOwnerPilot 在事务草稿上按值（isDeepStrictEqual）重核授权、路由
#   （id + state 代次）、锚 projectId/ledgerFileId；全部 expected refusal 作为 outcome 返回，no-write
#   提交之后才 raise——conflict = pilot_settlement_conflict（可重试、零写、封不死写门），error 提交后
#   再抛；事务内他人同键（activationId+messageId+ledgerFileId）已结清 → 幂等返回保留记录；入口级重复
#   预检在路由查找前（拒绝码不漂移）：同键 + 锚一致 → 保留记录，替换 id / 外项目 → pilot_settlement_mismatch
#   （settlement 记录不带 projectId，外项目由锚身份把守）；授权语义按协调裁定改为钉死消息 id 整体验证
#   （精确文本、live feishu 来源、p2p、锚 owner+chat、inbound received），去唯一性扫描——同文他消息既不
#   使钉死事实失效也不能顶替，回收副本仍拒，光凭文本不授权任何事。
#   窄链复跑（真实 close→发布结清缝 + 代次/两库关键路径；其余不重跑）：
node --test test/retired-tail-close-settlement.test.mjs test/retired-owner-tail-close.test.mjs \
  test/retired-owner-tail-close-review.test.mjs test/claude-ledger-retention.test.mjs \
  test/claude-handover-proposal.test.mjs
#   五文件 48/48/0/0，exit 0，3.8 s：seam 1（关闭前尾段红 PILOT_ROUTE_OPEN、身份换常量红、关闭后绿且
#   账本逐字节不变、原未知保留）+ tail-close 15 + review 15（peer-child 真句柄真入口：合法 close 落定、
#   conflict 可重试零写封不死写门、重复幂等返回保留记录、替换/外项目拒、钉死消息 id）+ retention 15
#   （两库封存、COPYFILE_EXCL 配对备份、reconcile 行级对照、positions 接线）+ proposal 2（同代次候选、
#   同阶段回执补发缝）。
#   窄链之外未重跑（照实）：真实 ST、全套、真实宿主实跑（1f 未测清单口径不变——closeRetiredOwnerPilot
#   本体仍无真实宿主实跑，样本到合同缝为止）；独立 Opus 复核仍未出结论，65f908a + 697ce02 + 4445633
#   保持临时、不冻结；生产未动，未启新试点。

# 1h) 站点钉定合入与接线（协调线 task_150f19ee3912；Opus 定向复核 7a78578 通过无阻断，msg_555a0b8ee24e）
#   合并 e2992b1（第一次 b688697 整文件取侧回退了 33b1a4c 围栏，被 acceptance R2 稳定红抓到，弃置重做，
#   见 §10.1），双向核验：
git diff --stat e2992b1 7a78578 -- src/   # 恰为 33b1a4c 增量：main.mjs +34/-4、managed-claude-routing.mjs +67
git diff --stat 4445633 e2992b1 -- src/   # 恰为 A4 增量：pilotId import、allow-list、组装七字段校验、close 全 site-pin 形
#   接线 824daa0：prepare 推导只读、入口一行 spread、fallback 不含（W1 源断言）；W2 七字段恰为
#   {projectId, activationId(启用中续期尾), ledgerFileId(物理身份), ownerId, chatId, messageId(staged),
#   feishuMessageId(原 Feishu id)}，Object.freeze，推导前后账本字节不变；W3 staged id 钉死（最新同文
#   副本不选中），unknown/异文/外部 chat/外部 actor/空 id 全在成 pin 前拒，字节副本库
#   “Original physical ledger changed”；W4 无环：关前 pilotSettlement = PILOT_ROUTE_OPEN 且 pin 可推导，
#   关后 settled:true（facts 逐项）且推导以 “not the enabled renewal tail” 拒——两步互不等待。
node --test test/claude-release-settlement-site.test.mjs          # 4/4（stash 弹回后红→绿同轮演示过：无接线时 W1 红 0/1）
#   只结清包预演（合成七字段站点，真实 bundleOwnerPair + 真实已安装 loader；无发布世系、无生产封印，
#   本宿主两精确入口都须在开写者前拒）：
ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper" \
  scripts/verify-settlement-site-package.mjs
#   候选：pin 数据字面量整嵌 + 唯一成员访问移交（`ownerPilotSettlementSite: site.ownerPilotSettlementSite`）
#   + `(state|raw).ownerPilotSettlementSite` 零命中（Core state 伪造 pin 无读路径——真句柄 P3 证明运行时拒）
#   + pilot_settlement_unpinned / pilotShape 七字段 / `ledgerFileIdNN !== siteNN.ledgerFileId` 拒绝码原样在包里；
#   回退：无成员访问移交。两入口在 installed loader 下开写者前拒（本宿主 host digest），writerOpened:false，
#   stateDir 清单前后一致、worker.lock/candidate-attempt/candidate-writer 均不存在、Core 身份不变。
#   （bundle 内嵌站点 define 含随机 stage 路径，故 main sha 每轮不同：本轮候选 15f33d84…、回退 42eb5103…；
#   稳定事实是树上的提交 SHA。）
#   交叉跑（协调线 msg_555a0b8ee24e：Opus 28 例 review suite + peer 原样拷贝，串行）：
node --test --test-concurrency=1 test/retired-owner-tail-close-review.test.mjs    # 28/28 ×3
#   产品 site-pin suite C1/C2 按新 peer 合同适配（126e7d5）后：
node --test --test-concurrency=1 test/retired-owner-tail-close-site-pin.test.mjs  # 5/5（A1/A2/B1 + 适配后 C1/C2）
#   最终树逐文件（全串行，一轮）：
for f in test/claude-release-settlement-site.test.mjs test/retired-owner-tail-close-site-pin.test.mjs \
  test/retired-owner-tail-close-review.test.mjs test/retired-owner-tail-close.test.mjs \
  test/retired-tail-close-settlement.test.mjs test/pilot-settlement.test.mjs \
  test/claude-paired-fallback-entry.test.mjs; do node --test --test-concurrency=1 "$f"; done
#   4 / 5 / 28 / 15 / 1 / 7 / 8（7 pass + 1 跳过：旧 r13 普通包对照，需 CINGCING_OLD_ORDINARY_ROOT），
#   fail 全 0；acceptance R2 在 e2992b1 后即绿（1.87 s），围栏未受合并影响。
#   未测（照实）：真实 ST、全套、真实宿主实跑（口径同 1f/1g——closeRetiredOwnerPilot 本体与整包启动到结清
#   的真实站点演练仍未跑，包预演止于 bundling + loader 拒绝 + 产品 peer 真句柄）；e2992b1 + 824daa0 + 126e7d5
#   保持临时、不冻结；生产未动，未启新试点。

# 1i) 真实站点只结清预演 + P2 有界尝试（协调线 task_a001e6062568；裁定 msg_c47404ec91c3 + msg_35f4acb9d670
#   + msg_869a2e120c3d；补上 §10.5 第 16 条前的两处缺口：「真实站点整包启动到结清从未跑」「真实锚项目账本行
#   从未读过」——在本轮边界内能做的部分）。驱动 d945ae3：scripts/verify-settlement-site-real.mjs，
#   证据样本 scripts/fixtures/verify-settlement-site-real-evidence.json。运行（真实已安装 loader 作 Electron Node）：
ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper" \
  scripts/verify-settlement-site-real.mjs
#   边界：两个站点 = 生产 state 目录五文件（state.json、conversations.sqlite、owner 对 + journal、
#   credential-intents.json）的 0700 私有 mktemp 副本（永不拷 worker.lock）；生产只 lstat（identity），SQLite
#   从不开生产文件；副本用后即删；只打印 id / 计数 / 摘要 / 拒绝码。凭据隔离：seatbelt 结构性不可用——
#   /bin/ps 是 setuid，Seatbelt 任何 profile 都拒其 exec（裸 (allow default) 亦拒；/bin/echo 可过），而真实入口
#   在子进程跑两次 /bin/ps（assertHost、candidateGeneration）——§10.5 第 13 条口径的实测确认；改用边界允许的
#   第二机制「剥离凭据」：副本无凭据材料、HOME 指向假副本家目录（无钥匙串）、监督端只对 token:* 回合成
#   token、其余 not_permitted；启动期间每秒 lsof -a -i 子进程对 → 非回环远端 0 条。
#   control（未改副本）：pin 推导当场以 "Original physical ledger changed" 拒（副本库身份 ≠ 锚记身份）；
#   真实 loader 引导（startup complete，0/9 连接）后 close-owner-pilot 同参三连拒，面板包装
#   {refused:true, code:"action_failed", message:"pilot_feishu_unavailable"}——连接门 assertSiteCurrent 在读任何
#   数据之前（src/main.mjs:3846）；零写（settlementFactsDigest 前后一致、行增量 {}、停机后无 sidecar、残留恰
#   4 文件、worker.lock 已释放）；发布层身份门 PILOT_LEDGER_IDENTITY（"Retained owner approval or physical
#   ledger changed"）——副本账本不能结清，两路证明。
#   re-anchored：仅 ownerPilotLedger.ledgerFileId 由生产的 f6ffa6ef… 改写为副本库自身 dd62131c…（副本
#   (dev, ino, birthtimeNs)），其余逐字段未动；预演专用、绝不用于生产。身份门通过（只剩 PILOT_ROUTE_OPEN =
#   链尾 enabled）；同一连接门三连拒、零写；**真实六行链首次整体读出**（inspectRetiredTail 全链过：逐行
#   approval/enrollment/dispatch/launch/stopReceipt、第 2-6 行 successor link、链尾 auth_grant_deadline 零提交；
#   managedExecutorRelease null）；内存克隆 reconcile（真实模块）恰两处差异（+ownerPilotSettlement、链尾
#   enabled/enabled → blocked/closed）且 pilotSettlement settled:true（facts schema 6 / enrollmentId aefba099-… /
#   lifecycle revoked）——「真实关闭会在真实数据上写什么」的机械答案；control 克隆 reconcile 后仍拒
#   PILOT_LEDGER_IDENTITY；无 pin 回退包在同一副本上过真实 loader 引导 + acceptance（worker running/complete，
#   fallback-established.json 的 stage/sqliteId 相符）。
#   P2 有界尝试（裁定 msg_869a2e120c3d 三）：第三份私有副本，state.json = 真实 reconcileRetiredOwnerTail 在
#   副本库真实六行上的机械产物（差异恰 +ownerPilotSettlement + 链尾 enabled→blocked/closed，另加声明的再锚定
#   一处；两库不动），对其跑真实 prepare-after-r13-diagnostics（不带 settlement flag、带
#   --managed-claude-proposal 指向不存在且从未被读的提案路径，HOME → 副本家目录）：在第一处活性核对即机械拒绝
#   ——open <副本>/.local/share/cingcing/worker.lock ENOENT，exit 1、零 stdout、state 摘要不变、stage 目录未
#   创建。副本无法持有真实在位写者身份；伪造即违裁定 → 记缺口（§4「包顺序」的 P2 prepare 前任绑定缺口 +
#   §10.5 第 17 条），不做任何手工拼装。
#   未测（照实）：真实 close 越过连接门后的持久化；已结清真实站点上的 P2；第二次结清幂等在真实 handler 上
#   未测（离线连接门不可越，由 Opus 28/28 ×3 合成站点真句柄套件覆盖）；生产未动，未启新试点。

# 1j) CLI 级整序预演（协调线 msg_658922598d08 第三轮；驱动提交 a147706）：scripts/rehearsal/cli-sequence-rehearsal.mjs
#   （真 stage-owner-pilot.mjs、真实参形状、真顺序）+ scripts/rehearsal/orca-shim.mjs（合成宿主观测）+
#   test/claude-release-cli-sequence-rehearsal.test.mjs（11 条：整序绿 + 红对照 + 冻结窗口孤儿零残留 +
#   驱动守卫五条（自有仓库/链接 worktree/符号链接/--red-control-seal 组合、git-common-dir 解析、大小写变体、
#   裸仓库、克隆内自调用）+ 跨世代后继序 --p3-only + shim snapshot 单元 + verify handover 分支源钉
#   ——后三条见 §11；
#   --test-concurrency=1，每个测试各自克隆钉死树并断言整份报告）。运行：
#   红对照自 4575c0f 起改为 HEAD 克隆 + `--red-control-seal` 注入反转的 49163c2 seal retained-arg 修复
#   （不再是 4525e8a 历史树克隆——旧树在本代宿主 pin 下 assertHost 先拒；上句「克隆钉死树」记 a147706 当时）。
#   驱动从冻结 SHA 的工作树运行，不从克隆内运行；`--clone` 只能是一次性克隆。
node --test --test-concurrency=1 test/claude-release-cli-sequence-rehearsal.test.mjs
#   站点：生产 state 目录四文件（state.json、conversations.sqlite、conversations.sqlite.owner.sqlite、
#   credential-intents.json）的 0700 私有副本（worker.lock 与热旁件永不拷贝；拷贝后断言 conversations.sqlite
#   无 -wal/-shm/-journal；副本与生产复制时刻的一致性**未证**——1i 复制时生产带着未消落的 owner journal，副本
#   照实落地，判定不依赖它，切换当天以停机后 stopped-backup 为准，§10.5 第 17 条），仅
#   ownerPilotLedger.ledgerFileId 再锚定到副本库自身身份（预演专用）；site.activeProjects
#   必须是完整 9 项目名册（checkProjectRecovery 要求 active.length === enabled.size）。宿主观测 = shim：只经
#   抛弃式克隆里的披露 overlay 提交到达（真实 orca CLI 从不被替换、真实宿主从不被问），只应答四个真实观测面
#   （status / plugin list / plugin dev load·unload / plugin dev request snapshot）；三个包都走真实批准流
#   （退出码 3 approval_required + 指纹 → 操作者形 --approve）；decide-owner-pilot-claude-handover 拒为
#   rehearsal_product_transaction_boundary（exit 5，请求已记录）。
#   绿序（HEAD 克隆，报告恰 20 步）：P1 = ordinary 包真实批准流加载 + 旧写者引导 → r13 结构性 pin 探针（逐字
#   "r13-diagnostics-280 physical ledger changed"，零写；该门对任何副本必拒——prepare 的 pin 推导在其之前照常
#   运行，故 P1 装配是机械的，正向 P1 prepare 只存在于真实站点）→ 机械装配（全名册、scopeDigest、prepared.json、
#   真实 build + 成对 bundle）→ verify 真绿（连接=活跃全 9）→ 停止旧写者、归档改名 retired-prepilot-root →
#   seal 真绿（49163c2 retained-arg 修复后）→ candidate 真实批准流加载/引导 → record-candidate 真 → 归档后
#   r13 探针（prepare oldRoot realpath lstat ENOENT，零写）→ 机械结清 = 真 reconcileRetiredOwnerTail 在副本
#   六行链上（授权 = 站点钉定的已验证消息；inspectRetiredTail 六行 + 链尾 auth_grant_deadline 零提交先证），
#   两个写者进程自结清起 SIGSTOP 冻结到 P2 verify（披露：离线 worker 的 WS 抖动会把内存态整文件重写、抹掉
#   结清——同一事实的 shim 域记录是 5 次连接修复；驱动的 finally 在任何退出路径上先 SIGCONT 并 stop/等退
#   所有被冻结写者再删目录——`--fault settle-window` 注入窗口内失败，修前 finally 留下两个 T 态孤儿
#   [实测：loader 主进程 + context-worker]，修后零残留），P2 前再断言 pilotSettlement settled → 结清后 flag
#   探针（无条件的 flag 拒绝：prepare-after-settlement 不接受 --owner-settlement-message-id，任何读取或
#   stage mkdir 之前，逐字 "prepare-after-settlement derives no settlement pin"，零写）→ P2 = 真 prepare-after-settlement
#   （pin 自 P1 site.json 原样携带 deep-equal、前任 = 已结清 P1 候选、retiredRoot = <p1-stage>/retired-pilot-root、
#   activationsDigest 与实时状态一致）→ verify 真绿 → 归档 retired-pilot-root → seal 真绿 → candidate 加载/
#   引导 → record-candidate 真 → switch 恰在受信写者边界停住：shim 记录恰一次 decide 请求（input 恰 {projectId}）、
#   intent 已写、无 switched 回执、Core 未动。三个零写探针的零写断言已升级为合成站点 home 的全树写面普查
#   （逐文件字节 sha256 前后对照；state.json / conversations.sqlite* / worker.lock / shim state 属在位写者域、
#   照实排除——普查覆盖 writer-stable 子集：credential-intents.json + hostProfile 全树），报告逐探针记
#   「census held」。红对照（同驱动、4525e8a 克隆、--p1-only）：verify 在旧树仍绿
#   （retained 列表已含 ordinaryR13）→ seal 恰以 "Existing reservation requires reconciliation" 拒、零写——
#   缺陷是 seal 特有，两树唯一差异是代码。
#   新事实（照实）：verify 在线集合 ⊄ 已核集合时向 stage 目录追加 prestop-connections.jsonl（§4.2「只读」的
#   唯一 stage 侧写面）；switch 的 decide 失败当时以裸 exec 抛出浮出（hostQuery 当时对非零子进程退出无回执包装——
#   回执原文落在转储 stdout；**该面已修**：hostQuery 自 e70d8d6 起把非零退出的回执码提为首行
#   「Original host receipt unavailable: <code> (exit N)」、回执原文随附、原错误留作 cause——解析不出回执对象的
#   stdout 原样重抛、exit-0-with-ok:false 的 need() 路径不变；驱动的 switch 边界断言随之匹配新首行）；生产此刻无
#   managed-claude.sqlite、无 claude-routing.json（P2 site 记录如实缺省：claudeLedgerId null、无
#   claudeRoutingSelection）；生产活跃名册 9 个项目。报告含真实生产 id（显示截断），0600 写出、永不提交
#   （report.sensitivity 声明 + 测试断言文件权限 600）。
#   未测（照实）：宿主观测是合成的（真实 app 的注册表观察本预演不覆盖，切换当天真实站点按 §4 实跑覆盖）；
#   close 与 switch 决定是产品事务，刻意不由 shim 模拟（真句柄套件覆盖：Opus 28/28 ×3 + site-pin C1/C2，
#   首次真实运行在切换当天）；record-candidate 的 connected 名册是 shim 事实；面板 close 在 CLI 层从未模拟
#   （结清是机械克隆内产物）；生产未动，无飞书调用，无模型调用，无第二个 app。
#   跨世代门（后继线提交新增）：P1 链的 pin 推导要求生产 tail 仍 enabled；生产 state 恰为「试点已结清 +
#   其 tail route blocked/closed」的落定签名时，任何 !--p3-only 的链调用在有合法一次性克隆的前提下于四文件
#   拷贝与任何合成站点写入之前拒：stderr 恰一行「P1 chain needs a pre-settlement production state; this
#   site is post-cutover — use --p3-only」+ 退出码 4 + 0600 门报告
#   {tailEnabledAtPinDerivation:false, settledAt, evaluatedStateJsonSha256}。门位于克隆质量守卫之后
#   （自有仓库/裸仓库/链接 worktree 等拒绝保持各自的消息与先序）；只拒该恰一签名（pre-settlement 状态或
#   生产 state.json 不可读时照常放行）；--p3-only 跳过本门（它就是跨世代路径）。测试侧映射：上述退出码 4 +
#   逐字行只在三个站点用例（整序绿/红对照/孤儿窗口）里映射为 t.skip（附原因）——生产已跨世代时这三条以
#   skip 落地，链覆盖由 §11 的 --p3-only 用例承担；除此之外任何失败仍是红。修复轮 R7（0decf26）把门谓词
#   抽成纯模块 scripts/rehearsal/p3-cross-generation-gate.mjs（只 import node:crypto、approval id 为参数，
#   单元钉 test/claude-p3-cross-generation-gate.test.mjs 10 例）；driver 只留一行 stderr / exit 4 /
#   0600 报告的机制，行为钉不变（详见 §11.2）。

# 2) 全套（默认并发；机器上同时有 A、B 两线的测试在跑）
node --test test/*.test.mjs
# c09668c：tests 3564 / pass 3545 / fail 14 / skipped 5 / todo 0，745 s
#   14 条失败全在产品线测试，不在发布层九个文件内。错误分三类：owner_busy / atomic_owner_busy（8 条：
#   managed-interactive-auth-source、managed-outbound-sender ×2、managed-pilot-authority、
#   owner-pilot-claude-handover-entry、plugin-isolated-adapter ×2、plugin-owner）——插件 owner / 原子命名空间被
#   同机并发的另一轮测试占着；计时上限（context-worker-interactive-auth ×2、plugin-owner-integration 等）；
#   version_probe_failed / fixture_failed（feishu-codex-vision、feishu-ws-async-host、plugin-isolated-adapter）。
# ca90e31：tests 3567 / pass 3560 / fail 2 / skipped 5 / todo 0，804 s（exit=1）
#   2 条失败同为 owner_busy（“Plugin owner unavailable”，acquirePluginOwner）：
#   test/context-worker-interactive-auth.test.mjs:892 “charged fork retains redacted authentication cause: missing-route”
#   test/runtime-ws-attempt.test.mjs:434 “replacement retires pending factory attempt before any subsequent native connect”
#   c09668c 时失败的其余文件（feishu-codex-vision、feishu-ws-async-host、managed-interactive-auth-source、
#   managed-outbound-sender、managed-pilot-authority、owner-pilot-claude-handover-entry、plugin-isolated-adapter、
#   plugin-owner-integration、plugin-owner）这次在默认并发下通过。
#   11 个文件单独串行重跑（--test-concurrency=1；两次全套里失败过的全部文件：context-worker-interactive-auth、
#   runtime-ws-attempt、feishu-codex-vision、feishu-ws-async-host、managed-interactive-auth-source、
#   managed-outbound-sender、managed-pilot-authority、owner-pilot-claude-handover-entry、plugin-isolated-adapter、
#   plugin-owner-integration、plugin-owner）：tests 455 / pass 452 / fail 0 / skipped 3，219 s（exit=0）。
#   两条 owner_busy 失败串行下不复现——归为同机并发争用（插件 owner 被另一轮测试占着），不是 ca90e31 的回归；
#   但默认并发下它们确实会红，整套 exit=1 这一点照实记，不改口径。
# 2909659（独立工作树 /private/tmp/cingcing-2909659-full；机器上同时有 A、B 两线的测试在跑）：
#   tests 3579 / pass 3567 / fail 7 / skipped 5 / todo 0，717 s（exit=1）
#   7 条失败分两类。① 六条是独立工作树自己的环境问题，不是 2909659 的回归：工作树的 node_modules 是指回
#   claude-release-rehearsal 的符号链接，esbuild 解析出的依赖路径落在工作树之外，scripts/build.mjs:204-209 的
#   “Invalid standalone Feishu WS worker dependency boundary”于是拒建（bundle ×3、feishu-isolated-build ×2、
#   managed-executor-build ×1）；同型回归在 ca90e31 / 2909659 之前的全套里从未出现，同目录构建在
#   claude-release-rehearsal 里直接通过。补成真实目录后重跑这五个文件（见下）。
#   ② 两条 owner_busy（“Plugin owner unavailable”，acquirePluginOwner）：context-worker-interactive-auth
#   “stop while parent source is pending remains responsive and joins actual child cleanup”、
#   managed-interactive-auth-source “original five-minute auth deadline fences owner-reentry without extending the grant”
#   ——与 ca90e31 那两条同型（同机并发争用，串行下不复现）。
#   补成真实目录后，五个文件单独串行重跑（--test-concurrency=1；bundle、feishu-isolated-build、
#   managed-executor-build、context-worker-interactive-auth、managed-interactive-auth-source）：
#   tests 96 / pass 96 / fail 0 / skipped 0，116 s（exit=0）。

# 3) 真实 loader 隔离路径（A 线工具 scripts/release/loader-boundary-rehearsal.mjs；lab 须 /private/tmp/<名>、0700）
mkdir -m 700 /private/tmp/cingcing-integ-lab
CINGCING_BUILD_DIR=/private/tmp/cingcing-integ-lab/build-candidate-c09668c node scripts/build.mjs   # exit 0
node scripts/release/loader-boundary-rehearsal.mjs probe /private/tmp/cingcing-integ-lab/probe-c09668c.json
node scripts/release/loader-boundary-rehearsal.mjs isolated /private/tmp/cingcing-integ-lab \
  /private/tmp/cingcing-integ-lab/build-candidate-c09668c \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/ordinary \
  /Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/offline \
  /private/tmp/cingcing-integ-lab/isolated-c09668c.json
# 末行 “ISOLATED OK …/isolated-<sha>.json”。两个 SHA 各跑一次，只换构建目录与报告名：
#   报告 sha256  probe-c09668c.json b132543b579635fee39f4c8ed1e2fed7c2c39faac094bcc949b4df01848e6544
#               isolated-c09668c.json 3f27e37e38e7426860c5eae03d1e8e120a102de4e490235b8d9ffd236989cfc4
#               probe-ca90e31.json 58a71af587dbfd016b60f96c9efdcb47fe863c378ceb9915825c62cd92231872
#               isolated-ca90e31.json 82883245aaa0edb4b34d1ddef1239847ab32f8a9ea3faadc84707a3482f18fd8
```

隔离路径量到什么：真实已安装 loader（`Orca Helper` + `plugin-host-entry.js`，asar `d3176585…`、loader
`3d2b34dc…`）在隔离 HOME 下，依次加载候选 → 回退 → 回退后的候选；监听地址经 lsof 核对只有 127.0.0.1——这只是
监听，没有网络沙箱、没有拦截外连：HOME 里没有飞书凭据（假 token，9 个活跃 0 连接）、没有入站，外连是否被尝试过
没有测，不以此证明“仅回环”（B 线更正 `msg_2b3cc02702f7`：`network*` 配 `local ip` 拦不住出站）；数据是 r13 线的离线副本数据是 r13 线的离线副本
（`state.json` 941 条消息 / 519 条投递 / 56 条决定 / 273 个事件 / 9 个项目）。

| 轮次 | 包 | 启动（c09668c / ca90e31） | Main / Context（ca90e31） | 监听（仅 127.0.0.1，ca90e31） | 竞争者 | 退出与锁 | Core 事实 | SQLite 事实 | 变更页（两次相同） |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 整合 SHA 的产品构建 | 3393 / 3549 ms，complete | 98159 / 98171（`conversations.sqlite` 唯一持有者） | 57564、57569 | “另一个 Cingcing 实例正在运行。”（首轮） | 均退出，锁已释放 | 计数、消息/投递/决定状态、绑定、活跃项目全部保留 | `quick_check ok`、外键违例 0、`user_version 6`、未停的启动 0、无退出的进程 0、预留 0、托管投递 0 | `[1]`（356352 字节，等长） |
| 2 | r13 普通包 `r13-diagnostics-280/ordinary` | 3017 / 3182 ms，complete | 98391 / 98410 | 57625、57626 | — | 同上 | 同上 | `[1]` |
| 3 | 整合 SHA 的产品构建（回退后） | 3051 / 3131 ms，complete | 98484 / 98485 | 57659、57660 | — | 同上 | 同上 | `[1]` |

离线副本未被改动（`state.json` `06f6565b…`、`conversations.sqlite` `37b427aa…`、`credential-intents.json`
`a6ba1372…` 前后一致）；宿主前后一致（`orca status`：pid 45091、runtimeId `871c7b4a…`、1.4.280）。两次运行的
连接都是 `degraded`、9 个活跃、0 个连接（lab 里是假凭据）。18:18 的探针看到生产 6/9 连接（离线：
`a0bf700b`、`cecb6109`、`ee812901`），18:03 是 9/9，17:20 prepare 时 7/9——连接在抖（§4.3）。

这条路径**没有**覆盖的：成对入口（`owner-pilot-entry.mjs` / `owner-pilot-fallback.mjs`，以及它们里面的
`assertHost`）——加载的是产品包 `main.mjs`；两库——离线副本是 r13 时代的，没有 `managed-claude.sqlite`
和 Claude 记录，轮次 2 的 r13 普通包只是唯一现成的普通包，不代表 §3 的回退目标；连接恢复——假凭据下
9 个活跃、0 个连接；批准流程——本线未运行任何 `orca plugin dev load` / `--approve`。探针报告里的
gap1/gap2/gap3 标志用的是工具内置的修复前清单，不是 `a95fa1a` 的 `assertHost` / prepare 门。

### 10.3 绑定范围验证

- 真实首站（只读）：生产 `claudeLedger` 与 `ownerPilotClaudeHandover` 均为 null，`ownerPilotLedger.projectId`
  = `e8bb718d-…`，无 `claude-routing.json`，无 `managed-claude.sqlite`，9 个活跃项目，worker 在跑（2026-11-28）。
  A 线真实 prepare `loader-rehearsal-280/site.json`：`claudeLedgerId: null`、无 `claudeRoutingSelection`、
  `projectId` = `e8bb718d-…`、同一 runtimeId。结论：首站的 Claude 绑定范围只有本轮目标，prepare 时没有别的
  绑定需要保护；切换当天须再核一次（§4.0）。
- 进程层（整合 SHA，`test/claude-paired-fallback-entry.test.mjs`）：范围文件 prepare `[p]`、选择文件 `[p,q]`
  → “Fallback Claude selection is not attributable to the staged scope”，整站不加载；R1、R2 两条 acceptance
  通过（§10.4）。

### 10.4 进程层：打包的正式回退入口（替身宿主，首站形态）

形态与生产一致：目标 `p` 是锚项目；试点已正式关闭（`closed` activation，带已接纳的来源）；handover 生效
（`ownerPilotClaudeHandover` 带 `decidedAt/notBefore/anchorDigest/activationsDigest`）；候选经 handoff 组合，
Core 把新建的 Claude 账本固定为 `fixed`，`fileId = sha(identity(文件))`。候选时代：`om_rb1` 已发、`om_rb2`
不确定投递、另一项目 `q` 普通；封存规格 `claudeLedgerId: null`、`claudeRoutingSelection [p,q]`；
`seal-rollback` 写出 `claude-ledger-evidence.json`。整文件跑（共用一个站点，第 1 条做首次激活）：

```sh
node --test test/claude-paired-fallback-entry.test.mjs     # tests 8 / pass 7 / skipped 1
```

| # | 用例 | 量到的结果 |
|---|---|---|
| 1 | refuses … | 四项入口拒绝（Core 账本被改、写者锁仍在、凭据日志未清、HOME 不符）；随后候选激活、封存：Core 记录 `fixed` 且 fileId 与实际文件一致，回执落盘 |
| 2 | reopens … | 同两份账本身份；Claude 行全部保留；旧 claim（`om_rb1`、`om_rb2`）拒绝、不确定投递不重发；目标新来源 `om_rb9` 围栏，owner 锚私聊收到**一次**通知；另一项目 `q` 普通写入；激活前后 Claude 账本字节一致（差异页 `[]`） |
| 3 | restart … | 回退包写入后重启再开：同样保留、同样拒绝、再围栏并再通知一次（每进程一次）、仍字节一致 |
| 4 | gone ledger | 删掉 `managed-claude.sqlite`：带封存回执 / 不带回执 / 残留选择文件点名 p、q，三种都在触碰站点前拒绝（“Claude ledger evidence names no file”、“Fallback Claude ledger is gone while Core still records it”） |
| 5 | scope | 选择文件越界 → 整站拒绝（§10.3） |
| 6 | acceptance R1 | 残留选择文件只剩目标：目标新来源围栏 + 一次通知（ outbound 恰好 +1），旧 claim 仍拒，另一项目普通 |
| 7 | acceptance R2 | 残留选择文件含目标与 `q` 的独立路由（回退入口过滤掉目标后 `q` 的路由保留）：`q` 跑 1 次 Claude 回合并回复；目标旧 claim 仍拒。**`ca90e31` 实测：目标的新来源落普通路径**（终端收到 1 条普通发送），无围栏、无通知。**`2909659`（DeepSeek `33b1a4c`）实测：目标锚私聊的新来源围栏，owner 收到恰好一次 `claude_handover_without_route` 通知；目标非锚私聊与第三项目 `r` 走普通路径**（outbound 恰好 +2） |
| 8 | old ordinary 772e40f | 跳过（未设 `CINGCING_OLD_ORDINARY_ROOT`） |

第 7 条在 `ca90e31` 上是实测结果的记录，不是认可：同一条回退，残留选择文件只剩目标时目标的 owner 被围栏并得到通知，
多保留一条独立路由时目标的新来源就回到普通终端。原因是 `src/main.mjs:892-944` 的 `if (selection)` 分支
没有 handover 围栏，`:945-953` 的 `claude_handover_without_route` 分支才有（以上为现行树行号，记的是
`ca90e31` 当时；现行树 `if (selection)` 内 `:908-927` 已含 33b1a4c 围栏，2909659 起）。B 线在
`a95fa1a` 与 `b69d47a` 上各自量到同样结果（`msg_3165d707b8e1`、`msg_9821e298635f`）。交协调线裁定（§8.1）→
已裁定要求围栏（`msg_455adce786ee`），DeepSeek `33b1a4c` 并入 `2909659` 后同一条用例量到围栏 + 一次通知（上表）。
字节一致那段里“第 7 条那种保留独立路由的形态下激活后字节必变”在 `2909659` 上同理：`q` 的组合路由一打开就做仅头部的写。

字节一致这件事本身：Core 记录为 `fixed` 时，回退入口的残留读取器只读打开 Claude 账本，激活不改一个字节；
早期 harness 不带 handover（记录停在 `unregistered`）时激活会改写第 1 页。机理与 B 线一致（`msg_63518de079de`）：
组合路由的写入器一打开就做一次仅头部的写（文件变更计数等，与是否服务过回合无关），所以第 7 条那种保留独立
路由的形态下激活后字节必变；残留读取器只读（第 2、3、6 条）字节不变。口径：组合形态下 Claude 账本与停机快照的
字节级一致只在加载前成立，加载后只判行级（§8.2）；首站 R1（残留选择文件只剩目标 → 挂起）Core 记录 `fixed` 时
激活后字节不变。

### 10.5 仍缺项（冻结前）

1. **D1 路径缺失的窄修**已并入整合（`42b3392`）；协调线独立复验通过（`msg_da05e000d5db`：B9 a–d 4/4，排队已认领未执行
   也通过），**D1 正式关闭**，`ca90e31` 含两者；本线未复验。冻结后 §10.2–§10.4 全部在冻结 SHA 复跑。
   W8 口径（同条）：宿主仅排队、未 ACK / claim / 执行的来源仍按撤回后首次产品接收的路径走，保留已认领去重。
2. **R2 形态的口径裁定**（§8.1、§10.4 第 7 条）：已裁定要求“保留独立路由时也围栏目标”（协调线 `msg_455adce786ee`）；
   DeepSeek `33b1a4c` 并入整合 `2909659`，acceptance R2 在整合 SHA 转绿（§10.2 1c）。A 线同处的未提交写法比较后未取（§10.1）。
   协调侧正式 acceptance 那次进程仍在等夹具退出；本机 13 文件定向复跑 exit=0，未复现。冻结 SHA 上须复跑。
3. **真实 loader 下的成对入口**（候选入口、回退入口的加载与拒绝，含 `assertHost`）：B 线接手，在 lab 站点用
   真实已安装 loader 加载 `bundle-owner-pair.mjs` 的产物（`msg_63518de079de`，待回报）；真实 Core 的 prepare 与
   只读实站核对仍归本线 / D 线。
4. **1.4.281 宿主上的 verify / seal / seal-rollback / switch / record-candidate / reconcile / close 实跑——仍缺**。
   1.4.280 时代的只读 prepare 证据（`loader-rehearsal-280/prepared.json`：基线 f1b361df…、来源 276d038…、
   审计 18/18、hostPid 45091 / runtimeId `871c7b4a…` / loader `3d2b34dc…` / asar `d3176585…`）对现宿主**不再构成
   证据**（其 site 记录现在会被 assertHost 拒）。1.4.280 上的实跑记录：2026-11-29 10:03–10:11 的 P1 窗口**实跑
   通过**了 prepare / verify / unload / archive / seal / load / approve（宿主 45091，证据
   `.superpowers/releases/p1-settlement-3733179/` + `r13-diagnostics-280/restore-281.json`）；record-candidate 与
   close 未到达；10:11:47 宿主重启升级后候选拒绝启动（`Unexpected production owner pilot loader`，ppid 钉），已用
   r13 普通包恢复。**1.4.281 上**至今只实跑过：unload（errored 候选）、de-archive（`mv`）、load + approve
   r13 普通包（10:14:36 起运行，10:16:29 9/9）；verify / seal / record-candidate / close 在 1.4.281 上仍无实跑。
   替身批准回执（`standin-approval.json`）与 `decide-owner-pilot-claude-handover` 的真实回执一次都没有。
   新 loader 字节下的候选 activate **不安排 isolated 实跑**（会用带凭据的副本再连一份 Feishu）；改以两条已核事实
   作证：(1) 生产 r13 普通包自 10:14:36 起就在新 loader `84e63c7a…`（9008 B）下运行（restarts 0，10:16:29 9/9）；
   (2) 协调线 10:5x 只读核对 `ps -o pid=,ppid=,args= -p 69639` → argv = [`…/Orca Helper`,
   `/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js`]，即 1.4.281 的
   loader 仍以 argv[1] = loader 路径在进程内跑插件代码——候选入口守卫 `process.argv[1] === loader`
   （`scripts/release/owner-pilot-entry.mjs:42-47`）的前提在 1.4.281 上成立。剩余未证 = 候选包本身在新 loader 下的
   activate，由 P1 窗口的 load 承担；失败 fallback = r13 普通包恢复（10:14 已实走一次）。
5. **“既有账本”形态**（prepare 时 `claudeLedgerId` 为字符串）：只有 A 线单元测试与 B 线覆盖；C 线 harness
   只覆盖候选新建形态。首站是候选新建形态，第二轮起才是既有账本。
6. **回退后撤回 handover 的出口**：账本有 uncertain 投递时产品拒绝撤回（`claude_handover_send_unconfirmed`），
   目标锚私聊持续围栏，只能按发布说明 §4 人工对账。运维是否接受这条路径，冻结前确认。
7. **连接恢复**没有真实证据：A 线 prepare 时目标未连接（7/9），18:03 探针 9/9，18:18 探针 6/9，连接在抖动；
   隔离路径假凭据下 0/9 连接，测不了恢复。§4.3 的停机前观测是唯一的准入依据。
8. **候选新建账本的可封存前提**（目标是锚项目且 handover 生效）只是实测结论，prepare 没有显式证明它；
   首站成立，换目标时须重核（§4.1）。
9. 旧 r13 普通包对照用例未跑（跳过）；该包已取消作回退目标，不影响结论。
10. **同一 stage 内切换回执丢失的补写**（§6 R4、§9）：发布器补丁已交付 `82014e8`（隔离样本先红后绿，§10.2 1b）；本轮修订
    把补写绑定到候选本次启动（可信启动记录 + 询问写者前写下的授权 + 决定不早于两者；§10.2 1d）。B 线对 `82014e8` 的复审
    （`msg_c3e91e1ecd4d`）确认了补写反例并指出单 runtimeId 不足以分辨候选启动，即本轮 (b) 的来源。
    真实宿主上的丢回执补写演练仍缺——发布器步骤宿主绑定，`scripts/fixtures/verify-owner-pilot-atomic-cutover.mjs`
    是唯一会拉起发布器的隔离夹具，但它在 `assertHost` 的宿主 pin 上过期（“Orca host/build changed since staging”，
    `ca90e31` 与 `82014e8` 同样 0/2），补丁前后一致，不能作证据。产品 decide 幂等（双击 / 重试只追加一次）进程内无缺口，
    缺真实宿主上的一次实跑回执。修订前封存的 stage 没有授权文件、回执无 `generation`，须重新 prepare（§9）。
11. **双库封存与对照**（§6 R3、§8.1）：发布器补丁已交付 `82014e8`——seal 按 prepare 的 `claudeLedgerId` 核对并做
    只读完整性 / 结构核对、成对备份（`handoff.json` 单列 `claudeLedger`，记现网文件身份）；seal-rollback 同样核对并成对
    备份；reconcile 对照 `claudeLedger` / `ownerPilotClaudeHandover` 记录与 Claude 账本行（§4.6、§4.11）。B 线复审
    （`msg_c3e91e1ecd4d`）量到旧对照的缺口（整表计数、按主键取列、NULL→值不比较）；本轮 (a) 改为 20 张表按真实主键整行
    含 NULL、只认产品自己的 forward transition，隔离样本 `test/claude-ledger-retention.test.mjs` 15 条（§10.2 1d）。
    B 线另核到成对入口在真实 loader 下 7/7 如期（`msg_a2e551464957`），并更正了自己早先的取样说法（以该条为准）。
    **真实宿主 / 真实文件上的 seal、seal-rollback、reconcile 一次都没有跑过**（同第 4、10 项），接线只按位置钉住。
    副本只作证据与受控恢复输入，回退入口仍只认实际文件的 identity，不做自动替换。
12. **正常路线的长回合行为**（协调线 `msg_6cc8a2db7903`）：超过 60 s 的 WS 回调超时后连接是否恢复，独立线在测；
    冻结生产候选前必须确认，本线未测、不计入任何一项证据。
13. **入口 / 宿主前提：成对入口的 `assertHost` 依赖 `/bin/ps`**（B 线 `msg_2b3cc02702f7`）：`originalProcess` 用
    `spawnSync /bin/ps` 核对宿主进程；在 seatbelt 沙箱里运行的插件宿主下，B 线七例全部在 `assertHost` 处 fatal
    （EPERM，不是类型化拒绝；exit 1、无锁、文件未动、未向宿主问任何东西）。现网 Orca Helper 不在沙箱里，本线真实
    loader 隔离路径也未遇到；若 Orca 的插件宿主将来带沙箱运行，须先放开 `/bin/ps` 或改入口的宿主身份核对方式。
    B 线量到的边界（`msg_beb1d23554af`）：只给 `/bin/ps` 这一个 literal 加 `(allow process-exec (literal "/bin/ps")
    (with no-sandbox))` 即可通过 `assertHost`，worker 及其子进程仍在外连 EPERM 的沙箱里；写成 `process-exec*` 会把
    worker 自己的外连也放出去（实测可连 1.1.1.1:443），不要那样放开。
    口径（B 线 `msg_a2e551464957`）：沙箱拒 `/bin/ps` 是 **C 线实验室夹具条件**，不是成对入口的正式前提——现网 Orca
    Helper 不在沙箱里，A 线成对入口在真实 loader 下 7/7。本步 §9 的启动时刻也读自 `/bin/ps`（`candidateGeneration`），
    同一口径。
14. **首站旧 Codex 路由的真实形态**（B 线 2026-11-28 19:37:05 CST 只读读取 `state.json`（9242998 字节那次）；这是该时刻的
    读取，不是发布时 prepare / verify 的证明）：锚项目 `e8bb718d-…` 的 `managedRuntimeRoutes.activations` 是**一条** owner 私聊
    路由链 0–5 层（`ownerDepth` 把独立批准映射到 4 + index，contract.mjs:126）：0 试点批准、1 `-successor-1`、2/3
    `-login-renewal-1/-2`（以上 closed）、4 独立批准 `owner-pilot-20b76786-…`（closed）、5 其 `-login-renewal-1`
    （**enabled/enabled**，`activations.at(-1)`，现行路由）。每行各一条带 dispatchId 的 admitted 来源，频道 = `owner-pilot:`
    + 自己的 approvalId，过现行 Core 校验。无 Claude handover。后果（按 `2909659` 代码）：
    - Core：`formallyClosed` 要求锚项目每条 activation 都 blocked/closed → 链尾 enabled 使 `decide-owner-pilot-claude-handover`
      与 prepare 的 Claude 提案以 `OWNER_PILOT_ROUTE_NOT_CLOSED` 拒绝；
    - 发布器：`pilotSettlement` 要求全 state 恰一条 activation（首站单路由形态），6 条 → `PILOT_ROUTE_OPEN`；链式结清规则只在
      原子前任上（`assertAtomicPilotStopped`），普通 r13 前任与 `pilotSettlement` 都不认链；
    - 深度 5 的 enabled 路由按代码没有受支持的受信写者能写成 closed（`reconcileRetiredR8` / `reconcileIndependentHistory`
      都不是为它写的；contract.mjs:188-199、327-342）——只按代码推得，B 线未独立核，记“待核”，不写成产品缺口。
    裁定（协调线 `msg_ec824906991e`、`msg_e718ff63291d`）：首站仍以原私聊交接为目标；发布器结清校验可在隔离测试内扩成
    链感知（全链与账本一一关联且全部正式关闭、enrollment durably ended、executor 释放；链尾 enabled 保持红例；不把终止旧
    路由等同允许新 activation，不绕过）；owner 已回复“同意结清旧试点”，但**授权 ≠ 实际结清**，发布工具仍按全链真实性校验；
    产品的可支持关闭入口另查另报。任何生产记录不在本线关闭 / 迁移；若正式切换确需操作，作为切换前置（§4.0）。
    本线 11-28 早先的 §10.3 记录没有数过 activation，是证据缺口；首站 R3 证据在候选窗口按真实链重取。
    链感知结清已交付（本轮，隔离样本先红后绿，§10.2 1e）：`pilotEnrollmentRelease` 增加链形态——全链须是 owner
    批准的连续深度序（0..n-1；外来路由、断档仍 `PILOT_ROUTE_OPEN`），Core 自己的 `formallyClosed` 对整链成立
    （链尾 enabled、中间未关保持红例），相邻两行过 Core 自己的 `closedOwnerPredecessor`，并逐行与原账一一绑定：
    该 approval 恰一条 enrollment 且 id / project / channel（`owner-pilot:`+自己 approvalId）/ agent 相符、
    lifecycle durably ended、恰一条 dispatch 与该行 admitted 来源的 dispatchId + sourceKey 相符、恰一条 launch
    以同 owner / workspace 绑定到该 enrollment，第二条起恰一条 successor link 且 predecessor / original_approval /
    owner_source 相符；链外不得再有 owner 试点 enrollment；executor 释放与回执码原样保留
    （`PILOT_EXIT_RECEIPT_MISSING` 等）。绑定不符新码 `PILOT_CHAIN_MISMATCH`。口径：结清是账目证明，不重审进站
    失败码 / 发送目标（那是准入与 decide 的严格性，本函数不复制）；终止旧路由不等同允许新 activation——函数只读、
    不写任何记录，candidate 的 decide 仍在 Core 边界重查 `formallyClosed`，宿主批准一步未绕过。未测与前提照实记：
    真实锚项目的账本行从未被读过（B 线那次只读 `state.json`），生产六行是否逐行满足绑定未证；真实链的 R3 证据按
    裁定在候选窗口重取；深度 5 路由的受支持关闭入口仍未交付（另线），样本按合同构造的是关闭后的形态——若真实
    关闭写法与该形态不同（例如 lifecycle 非 revoked/disabled），结清会拒绝并以 `PILOT_CHAIN_MISMATCH` 如实上报，
    到时候按真实行修订样本，不放宽规则。
15. **关闭入口合入后的余项**（§10.2 1f，task_33f3ee980202）：第 14 条“深度 5 路由没有受支持的受信关闭入口”
    已由产品关闭入口 7aedfad 回答——临时合入 65f908a 后，同一真实 v6 六段夹具上关闭→prepare 缝全绿
    （尾段红例、身份绑定、原未知保留三条关键链全过），其接线缺口（三字段输入带不上 ledgerFileId、
    受信关闭必抛 Retired owner tail unavailable）已按最窄修法绑定 authority 身份修复（697ce02）。
    复核钉死的 A1 真入口阻断（snapshot 与事务草稿是两次 structuredClone、修复前的 `!==` 重核永真失败 →
    每次真实 close 在事务内抛错、写门对任一 rejected write 永久封死、误报 writer/owner_cleanup_unconfirmed）
    已由产品线 acaa7da 修复，按协调线 cherry-pick 合入本线（4445633，seam 不重复合两份；
    task_78d50cae0ada）：conflict 改为可重试零写的 pilot_settlement_conflict、在 no-write 提交后抛出，
    重复结清幂等返回保留记录（替换 id / 外项目 → pilot_settlement_mismatch），授权改为钉死消息 id
    整体验证；窄链复跑（close→结清缝 + 代次/两库）五文件 48/48（§10.2 1g）。
    仍缺：closeRetiredOwnerPilot 本体无真实宿主实跑（样本到合同缝为止）；真实锚项目账本行仍未读、
    生产逐行绑定未证（本条第 14 款口径不变）；独立 Opus 复核并行未出结论，65f908a + 697ce02 + 4445633
    保持临时、不冻结；生产未动，未启新试点。
15. **R2 形态的 A 线反例对照**（协调线 `msg_3763b20157cc`、裁定 `msg_0b5d2131fb23`）：A 线备选 `71bc1c3` 的 E3c / E3d
    行为断言拿到整合树（`8350c92` + 本轮发布器修订，src 即 `33b1a4c`）上跑：E3d 通过；E3c 的行为断言全部成立
    （锚私聊围栏 + 一次 owner 通知、无模型回合、独立路由服务、目标另一私聊普通、试点指令仍拒、记录未动、claim 恰为已服务
    的两条；**重新打开**后——关闭实例、去掉记录、同一独立选择重开——锚私聊立即回到普通路径，旧 claim 仍拒、不再通知）。
    唯一差异是面板：`33b1a4c` 对目标给出 `suspended / claude_handover_without_route / fenced:true`，A 线版本无键。裁定保留
    `33b1a4c`（面板明确是可见性优点），不重开两版，手册按此更新（§10）。注意：E3c 的恢复证据是**重新打开之后**的行为，
    不是同实例内撤回的实测；当前普通回退是否支持同实例正式撤回以实际入口合同为准。
16. **已结清重复分支不比对 site.ledgerFileId**（Opus 定向复核的非阻断观察，协调裁定 `msg_555a0b8ee24e`：本轮不改
    行为，只记余项）：`src/main.mjs` closeRetiredOwnerPilot 的已结清分支（`e2992b1` 后约 3786 行）对重复请求只比较
    `settled.activationId` / `settled.authorizationMessageId`（对入口输入）与 `settled.ledgerFileId`（对**当前** service
    的物理账本身份），不回看站点钉定的 `site.ledgerFileId`——钉定在首次结清前已把守（新 close 路径读任何东西前先
    `ledgerFileId !== site.ledgerFileId` 拒），结清记录本身不可变且携带绑定，结清后物理库被换仍会因 settled vs 当前
    service 身份不符而 mismatch；缺口仅在重复路径不再重核 pin 对象自身。裁定按上述口径维持行为，冻结前如产品线另议
    再跟。
17. **真实站点只结清预演的余项**（§10.2 1i，task_a001e6062568；裁定 `msg_c47404ec91c3` / `msg_35f4acb9d670` /
    `msg_869a2e120c3d`）：
    - **真实 close 越过连接门后的持久化从未实跑**：`closeRetiredOwnerPilot` 读任何东西前先 `assertSiteCurrent`
      （锚项目调用时刻须 `connected`，否则 `pilot_feishu_unavailable`，面板包装 `action_failed`），离线副本全部停在
      门上；写入路径由 Opus 28/28 ×3 真实 handler 套件（合成站点）+ tail-close 15/15 + pilot-settlement 7/7 覆盖；
      真实账本上的首次真实 close 就是生产步骤本身，需用户同意。同一实例三连同参拒 = 被拒不毒化实例（零写、可重试，
      处置是等连接稳定后同一实例重试，不必重新 stage）。
    - **已结清真实站点上的 P2**：代码级缺口**已交付**（task_fc12167e16f2，本手册同轮更新）——§4「包顺序」的 P2 命令
      已是 `prepare-after-settlement`：前任由证据绑定（在位写者 = staged P1 candidate 包 + P1 site.json 七字段 pin +
      P1 清单/record-candidate 代次回执 + Core 结清逐字段相符 + 物理账本身份 + `pilotSettlement` 实判 + 链尾
      blocked/closed），不带 settlement flag（带即拒，读取之前），全部拒绝零写；宿主当时按 1.4.280 校验（该钉已由
      76d1a39 改为 1.4.281，test/claude-release-prepare-after-settlement.test.mjs:209 与 :219 同步改钉）。红对照钉死：
      r13 动作的档案路径绑定原样保留（P1 归档后机械拒绝）；record-candidate 后的一致换包 + 重算清单同样拒
      （「Settled predecessor inventory receipt changed」，S3f；该回执是完整性证据而非认证链——与被哈希文件同目录
      同权限、外层无哈希链，信任边界见 §4「包顺序」）；测试 `test/claude-release-prepare-after-settlement.test.mjs`
      12/12（含真实在位写者的只读 CLI 拒绝、r13 动作对异乡写者家目录的零写拒绝），相邻发布层套件全绿。当时观察不变：
      第三份副本上的真实 prepare 在 worker.lock ENOENT 即拒（零写、stage 目录未创建、提案从未被读）。
      **真实结清站点上的 P2 实跑仍待切换当天**。
    - **新动作的 CLI 级正向绿灯离线不可行（有界尝试，task_fc12167e16f2 后续；守卫指名）**：链条「真实 stage P1（带 pin）→
      机械落真实 reconcile 产物 → 真实 loader 引导候选 → 真实 CLI record-candidate → 真实 CLI
      prepare-after-settlement」断在 **prepare 的 hostQuery 活性门**（`scripts/stage-owner-pilot.mjs:976-980`）：真实
      `orca status --environment local` 按 PROFILE 应答（HOME + ORCA_USER_DATA_PATH 指向副本即查副本，实测
      `ok:true` 但 `app.running:false`、`runtime.state:"not_running"`），而 prepare 要求
      `host.app.pid === hostPid`（在位写者链的宿主）→ "Unexpected running publish host"；该门在
      `mkdirSync(stage)`（:711）之前，拒绝零写。同族守卫贯穿后续每一步：verify/seal/record-candidate/switch 都以
      `hostQuery`（status / plugin list / plugin dev request snapshot）观察站点实时宿主——候选必须被**运行中的真实
      app 加载**才有回执（"Original host receipt unavailable"）；record-candidate 的
      `assertReleaseConnections` 另要求所需项目 `connected`（离线副本全部 error，先前预演实测 0/9）。离线满足这些门的
      唯一路径是在副本 profile 上起**第二个真实 app 实例**——那会用站点身份发起真实 WS/飞书连接，越过「无飞书调用、
      生产不动」边界；伪造 host 回执即违裁定。这与 offline close 必拒 `pilot_feishu_unavailable` 同构：在位写者机器
      （worker.lock / ps / writableHolders / candidateGeneration）副本可证（先前预演已证），宿主注册表观察不可。
      切换当天在真实站点上按 §4 顺序实跑即是补这一环。
    - **再锚定声明（预演专用）**：仅 `ownerPilotLedger.ledgerFileId` 由 `f6ffa6ef…` 改写为副本库自身身份
      `dd62131c…`（副本 (dev, ino, birthtimeNs)），其余逐字段未动；**绝不用于生产**。
    - **生产文件时点身份**（裁定：切换当天须重读）：readAt 2026-11-28T16:38:40.698Z、dev 16777234、ino 20003217、
      birthtimeNs 1794560851365693092、size 364544、mtimeMs 1795866420771、identitySha
      `f6ffa6eff185cae7878c5369bfefacf2da7bdd23ec6c04efd57f0fc15f44d007` = 锚记身份（当时生产 `connected`）。
    - **seatbelt 实测确认第 13 条**：/bin/ps setuid，Seatbelt 任何 profile 拒其 exec；真实入口子进程两次 /bin/ps →
      凭据隔离走「剥离凭据」机制（副本无凭据材料 + 假 HOME 无钥匙串 + 监督端只回合成 token + 每秒 lsof 子进程对，
      非回环远端 0 条）。
    - **生产锚项目连接在抖**（协调线 00:41 只读 connected；本轮两份副本一份 connected、一份 reconnecting）——切换
      按 §4.3 / §5 等连接窗；P1 的 close 与 P2 的 switch 受同一类连接门约束。
    - **观测面照实余项（写面普查不完整）**：lsof 每秒采样只覆盖其运行窗口——三个拒绝 close 探针与回滚引导
      （rollback boot）期间**未采样**，这些窗口的连接/写活动无观测；写面清单也未穷尽：两库的内容级摘要（探针间只
      对照了 state 摘要与行数，未做字节级连续对照）、`credential-intents.json` 的内容、副本 home 之外的 state
      目录、hostProfile、stage 目录（verify 的 prestop-connections.jsonl 之外）、TMPDIR 都未纳入写观测。orca 之被
      排除只经由 PATH（副本环境把真实 CLI 挪出 PATH）——绝对路径调用仍可达，是结构性弱点而非已证不可能。
    - **复制时点的 owner journal（照实）**：1i 复制生产库时，生产侧存在一个未消落的
      `conversations.sqlite.owner.sqlite-journal`（1i 的边界记录「owner 对 + journal」即含它），副本因此带着该
      journal 落地。切换当天以 stage 工具的停机后 `stopped-backup` 为准（§4.6：停机后无写者、journal 已消落）。
      **更正**：先前一句「seal 的通过条件本就要求无 `-journal` 旁件」不准确——seal 的旁件门只查
      `conversations.sqlite` 的 `-wal`/`-shm`/`-journal`（stage :952-953 备份前、:985-986 备份中），owner 库不在
      该门内；seal 以读写 `BEGIN EXCLUSIVE` 打开 owner 库（:957），owner journal 若仍热会被 SQLite 的标准
      热日志恢复**静默回滚**（内容无损，但「seal 会因 owner journal 拒绝」并不成立）；不能以「seal 会拒」为由
      跳过本条，以停机后 stopped-backup 为准的处置不变；副本上的旧 journal 不参与任何判定。
18. **CLI 级整序预演的余项**（§10.2 1j，协调线 msg_658922598d08 第三轮；驱动提交 `a147706`）：真 stage 工具、
    真实参形状、真两包顺序在合成站点上全序跑通（绿 20 步：P1 真 verify/seal/record-candidate + 三个零写拒绝
    探针逐字码 + 机械结清 + P2 真 prepare-after-settlement（pin 原样携带）/verify/seal/record-candidate +
    switch 恰停在受信写者边界；红对照 4525e8a --p1-only：同树 verify 绿、seal 恰以
    "Existing reservation requires reconciliation" 拒零写）。**本预演不证**：宿主观测（shim 合成——真实 app 的
    status/plugin 注册表/snapshot 观察面未覆盖，切换当天真实站点按 §4 实跑）；close 与 switch 决定两个产品事务
    （真句柄套件覆盖：Opus 28/28 ×3 + site-pin C1/C2；首次真实运行 = 切换当天）；record-candidate 的 connected
    名册是 shim 事实；面板 close 在 CLI 层从未模拟（结清为机械克隆内产物）；正向 P1 prepare 对任何副本必拒
    （r13 结构性 pin），其正向绿灯只存在于真实站点。期间新事实：verify 会向 stage 目录追加
    prestop-connections.jsonl（§4.2 已声明该写面）；switch 的 decide 失败以裸 exec 抛出浮出（hostQuery 对非零
    子进程退出无回执包装）；生产名册 9 个活跃项目；生产 state 目录此刻无 managed-claude.sqlite 与
    claude-routing.json（site 记录如实缺省）。
19. **切换当天实跑记录（2026-11-29，本节各项里「切换当天实跑」类缺口以本条为准逐项闭合）**：P1
    （候选 `p1-settlement-675dd1d`）于 2026-11-29 12:15:58 CST、P2（候选 `p2-handover-43ff618`）于 14:25:45 CST
    在 Orca 1.4.281 上完成（宿主 pid 66460 / runtimeId `b2ce1a44-…`，与 §4.0 的窗口内期望值一致；候选批准指纹
    P1 `ap1-7d869ba1…` / P2 `ap1-0eb791a5…`）。期间锚项目私聊中断约 66 s 后恢复；14:28 两次飞书验证通过
    （「收到 1」「上一条是 1」）。凭据录入按 §4 的 set-claude-credential 由协调线代为执行（用户授权，value
    取自本机仓库外配置文件）——这是对 :150「owner 本人亲手执行」的偏离，照实记录。候选仍是一次性、宿主重启后
    的恢复路径仍未交付——该必须项维持不变，见 §4「包顺序」与 :192-193。


## 11. 跨世代后继路径（P2 落定之后：prepare-after-handover 与 `--p3-only` 预演）

P2 于 2026-11-29 14:25:45 上线生效（§10.2 1j 门即以该落定签名为界）之后，「已经在手的 P2 的后继」
成为 prepare 家族的第四条路径：后继 prepare 以**已交付的 P2 自身**为前身证据（live：worker.lock 持有者
就是前身；dead：整机重启杀死了已交付的 P2，只剩新宿主世代可接受）。本节记录该路径的四次提交、
后续修复轮（R1–R8 独立复核裁定）的提交链、
跨世代门、`--p3-only` 预演的全部步骤与边界，以及预演在 stage verify 上发现的两个真实缺陷（行为红）
及其修复。分支 `shuli/shuli/claude-restart-recovery`，基线 `43ff618`（P2 冻结提交）；修复轮分支
`shuli/rr-fix`，基线 `bc15c26`（= 4c）。

### 11.1 提交链（TDD；基线 43ff618；3b 为提交 3 测试侧缺陷的更正提交）

| 提交 | 内容 |
|---|---|
| `a02ed0a`（1/4） | 证据模块 `scripts/release/claude-handover-predecessor.mjs`（只读前身身份，live/dead 两态）+ `test/claude-handover-predecessor.test.mjs` 31 例。live：worker.lock 持有者必须存活、是宿主的 loader 子进程、唯一 Context 子进程跑在 staged `candidate` 包内；P2 自己的 stage 记录（site/attempt/writer/complete/switched/artifacts/stop backup）逐项核对，记录的 candidate generation 与 switched receipt 的 generation 都必须深度等于现推导；Core 尾（handover 逐字段生效、claudeLedger 是 Core 固定的文件、真实 pilotSettlement 已结清）。dead：只接受新宿主世代（site 的 hostPid 与 runtimeId 必须都不同，否则 `predecessor_died_on_current_host`）；记录的 writer/Context 进程必须已死（活着的同命令行拒、无记录行拒、异命令行 = pid 复用接受并报告 `pid_reused`）；残锁记 `staleLock:{pid, willBeRetiredAt:"seal"}` 交 seal 改名退役（绝不删除）；记录 generation 逐字段核对 + 三个记录哈希 + artifacts sha 与包 manifest 漂移核对；三个账本无写者；插件注册（含 errored）拒。`journalReport`：writing 拒、unreconciled 以 `reRecordAfterLoad:true` 放行。evidence digest = 十六身份字段的规范化 JSON sha256（`--confirm` 的唯一函数）。红：31 例在模块缺席树上 ERR_MODULE_NOT_FOUND（/tmp/chp-red1.log）；绿 31/31（/tmp/chp-green1.log） |
| `b7d057b`（2/4） | stage 接线：`inspect-handover-predecessor`（只读打印 {mode, predecessorStage, digest, checks 全 PASS}）+ `prepare-after-handover`（先重算全部证据，`--confirm` 必须逐字等于 digest 否则「evidence changed since inspect」零写；发布档案门 dirname(stage)===releaseParent；前身 prepared.json source 必须是 HEAD 祖先；新 site 携带 P2 的 settled pin / settlement site pin / managedClaudeRouting / managedClaudeHandover / claudeRoutingSelection / projectId / scopeDigest，新增 `ownerPilotHandoverPredecessor` 记录；`retiredRoot` = 前身 stage 的 `retired-pilot-root`（旧 P2 candidate 归档进它自己的 stage）；orca-plugin.json 必须与前身逐字节相同；dead 模式分支在普通 prepare 的 worker.lock 读取**之前**独立成支）+ verify 的 handover 分支（先于 settled）+ dead-mode verify 分支 + seal 的 dead 残锁退役（foreign pid / 未全死 generation 拒零写）+ `assertHost` ordinary281 臂加 `ownerPilotHandoverPredecessor`。8 例套件（S1 源钉 + S2 seal 残锁真实三进程 + C1 CLI live 全流 + C2 九个用法拒 + C3 P1 形前身拒 + C4 死在当前宿主拒）。红 8/8（/tmp/pah-red2.log、/tmp/pah-red3.log），绿 8/8（/tmp/pah-green4.log） |
| `db929a8` | 驱动加固 D1-D6（freeze-281 §5 R1 + host-pin REVIEW-2）：git-common-dir 大小写规范本位 + insideWorkTree 守卫；驱动 gitEnv() 剥 GIT_* + GIT_OPTIONAL_LOCKS=0；守卫用例 +3 |
| `07d1115` | 手册 doc-only：三句 current-checklist 不再声称 1.4.281 代缺实跑（11-29 P1/P2 上线已交付）；1j 块补驱动/克隆纪律一句 |
| `47d0612` | 合并 07d1115 加固线进后继线（协调提前告知 2 第 2 项；无冲突） |
| 提交 3（本线） | 预演延续：`--p3-only` + 跨世代门 + 24 步 P3/P4 全序（§11.3）+ stage verify 两缺陷修复（§11.4）+ 测试侧 skip 映射、`--p3-only` 用例、shim snapshot 单元用例 + verify 修复源钉用例（§11.5） |
| `e4fdfd6`（3b） | 提交 3 测试文件自带两缺陷的更正（红 = 树 3776567 上的 /tmp/p3-suite-green2.log：6 过 / 2 红 / 3 skip，详见 §11.5）：`--p3-only` 用例四条报告断言读了驱动不存在的 `.detail` 嵌套键（record() 平铺字段，驱动本身 24 步全绿也被访问器 TypeError 打死）→ 改平铺访问 ×4；源钉切片上界仍是 verifyRollbackState（在 verifyLivePackage 之前，切片为空自红）→ 改 verifyStartingJournal。仅此一个测试文件、两个断言侧 hunk |
| 提交 4（本提交） | 本节 + §10.2 1j 的计数行与跨世代门说明（doc-only） |
| `e8ecc85`（4b） | prepare-after-settlement 套件两枚过期源钉的更正（b7d057b 披露过的两行接线使然，邻近套件线末才跑故此刻显形；红 = /tmp/p3-adj-pas.log，树 335d2fa，13 例 12 过 1 红）：assertHost ordinary-281 臂补 `|| spec.ownerPilotHandoverPredecessor` 后旧钉不匹配 → 重钉三臂式（钉得更严）；verify 的 live 调用新增第八参 `spec.ownerPilotHandoverPredecessor` 后旧调用形状钉不匹配 → 重钉含第八参。S1 其余十二枚钉逐一对照现树复核仍匹配；无任何断言放松。修后邻近套件账：prepare-after-settlement 13/13（/tmp/p3-adj-pas-green.log）、credential-intent-settlement 11/11、credential-journal 60/60。rehearsal 套件的输入（驱动/shim/夹具/stage 工具）在本提交无变化，green3（/tmp/p3-suite-green3.log）仍为其正式绿 |
| `b23baed`（修复 R1，C1） | P3 站点的 handover 改为**从当前 Core 重派生**（`claudeHandoverRecord` + 新导出 `rederiveSuccessorHandover`）：旧实现逐字复制 P2 site 记录里的 `managedClaudeHandover`——那是生产形记录（无 inEffect；切换日前 Core 可能又前进），真实站点上 record-candidate 会以 `PILOT_START_UNAVAILABLE` 拒。成功路径夹具补真实 inEffect；无在效 handover 时 `rederiveSuccessorHandover` 拒零写。其 settlement 对照是**六键逐一比较的显式超集** {schema, ledgerFileId, enrollmentId, lifecycle, anchorDigest, activationsDigest}（缺键 = 不等，锚/激活摘要翻转即拒；上一轮报告称 R1「无偏离」不实——当时实际只比了四键，缺两枚摘要键，由后续 rr-followup 轮补足） |
| `a33eaf0`（修复 R2，C2） | 共享 `assertSwitchedReceiptBindsCandidate`：live 收据钉 generation/stage/runtimeId/sqliteId/settlement；dead 侧另钉 writerRecord.stage/sqliteId、generation 的 main/context 进程行、site.candidate === join(stage,"candidate")、identity(site.candidate,true) === candidateId——「已切换」回执不再能挪用到别的候选/世代/stage。9 例拒+零写；驱动/夹具升级到生产收据形状。回执的 `decided`/`reissued` 是**来源旗标（provenance flags），不是两种不同的结算**：写入方只产三种形状——decided:true（无 reissued 键）、decided:false + reissued:true（补发）、decided:false（无 reissued 键，核验在效）——形状核验拒收其它一切组合（后续 rr-followup 轮补入共享绑定） |
| `69d89f3`（修复 R3，C5） | dead 模式三方退出核对：`assertPredecessorsExited` 的 dead 臂绑定记录的 main/context 进程行（`exited(pid) || 有记录行且 originalProcess(pid) ≠ 记录行`）；`exited()` EPERM→false（杀不了的探询不再崩溃） |
| `4edb149`（修复 R4，C6） | dead 宿主换世判据收紧：`hostLine !== undefined && hostLine !== site.hostProcess` 才构成 pid 复用接受——无 ps 证据的存活 pid 不再被误判为新世代 |
| `d9cea99` + `a9ffea7`（修复 R5，C3） | seal 残留锁顺序反转：`checkQuiescentHost` 拆出只读半 `assertQuiescentHostReadonly`（导出）+ 锁裁决；seal dead 分支改为**全部只读门先于 rename**（残锁退役改名放最后）——此前改名之后任何拒绝都已写出（S2d 行为红证明现树会覆盖预置退役证据）。S1/S2a 重钉；S2d/S2e/S2f 三个行为守卫（shim worktree 真门全过离线）；邻近 H2 过期钉重钉三臂式（a9ffea7，基线 bc15c26 即过期） |
| `2a8d874`（修复 R6，C4） | 证据摘要 7→8 文件：STAGE_FILES 增 `prepared.json`（后继 prepare 的 merge-base 祖先核对正消费它）；两模式 + 后继 prepare 对缺失 prepared 显式拒；**全部证据文件与凭据 journal 只读一次**（`stageReader` 缓存字节，sha 与 parse 同源——两次读可跨一次改写）；`--confirm` 与证据摘要**逐字比较**（使用门接受任意 64 位十六进制串、不区分大小写——粘贴大写摘要不是用法错误；大小写变体由逐字比较以 evidence-drift 消息拒，绝不做大小写归一；非十六进制 64 串仍在使用门拒） |
| `0decf26`（修复 R7，M7） | 跨世代门谓词抽成可导入纯模块 `scripts/rehearsal/p3-cross-generation-gate.mjs`（只 import node:crypto；approval id 为参数——拷出驱动无 src/ 也能加载、照常在自己仓库守卫上拒）；driver 调 `p3GateVerdict(bytes, {independentLoginRenewal})`，exit 4 + 0600 报告 {refusal, site} 不变；单元套件 `test/claude-p3-cross-generation-gate.test.mjs` 10 例（签名用例 + 报告字段 + 驱动机制源钉 + 行为套件门行逐字节一致钉） |
| `b9d580d`（修复 R8） | dead 侧缺 inventory 显式拒的行为钉：删 artifacts.json 的 dead 世界恰以 "The failed predecessor's stage has no inventory receipt" 拒、零写（红对照：摘掉显式 need 则退化为 stageReader 通用句——用例钉的是显式消息） |
| 修复轮手册提交（本提交） | 本节 + §10.2 1j 的门模块说明（doc-only）；全手册对修复轮改文件的行号引用重新对准 |
| `b41c3f7`（修复 11，R7 的伴随重钉） | 行为套件自托管守卫用例的逐文件拷贝清单补上 `p3-cross-generation-gate.mjs`——R7 抽取后驱动多了一条静态兄弟 import，旧清单拷出的驱动在模块加载即 ERR_MODULE_NOT_FOUND、到不了用例所钉的自己仓库守卫（红 = final-rehearsal.log on 8274633：11/7/1/3）；断言零改动（status 1、守卫正则、无 overlay 提交、sim 树 census 均原样——census 在拷贝后采集）；绿 = final-rehearsal2.log 11/8/0/3 skip |
| `9bb839b`（隔离轮 1，Codex §Q6） | 夹具层「真实工作区隔离」：新模块 `scripts/rehearsal/rehearsal-workspaces.mjs`（只 import node 内建），驱动在**两条生产 state 复制链的写回之前**重写全部 projects/connectionWorkspacePath/targets 的 workspacePath 到预演私有 work root（`<work>/workspaces`，0700 + git init，git 失败披露不吞），并在 boot() 每次 `startInstalledLoader` 之前对 state 现读字节断言不再解析任何生产路径（前缀 = 全部原 workspacePath + 生产 stateDir + 真实 HOME 的 cingcing 目录，realpath/resolve 归一 + 分隔符结尾）；拒绝 = 非零退出 + 0600 报告 `report.isolation.lastRefusal`。详见 §11.3 隔离段 |
| `584e7c1`（隔离轮 2） | 单元套件 `test/claude-rehearsal-workspaces.test.mjs` 11 例（重写覆盖/互异、深拷不改输入、三类残留各带字段路径、前缀边界 `/a/b` 不吃 `/a/bc`、0700/git/失败披露、幂等、内建-only import 钉）；行为套件增隔离报告钉（`isolation.productionPathsAbsent === true`、workRoot 形状、报告无真实路径泄漏、`.superpowers` 预演工件豁免）+ 静态接线钉（两链重写 + boot 断言序、无 isolationAllowlist、零命中注释更正）+ 自托管守卫拷贝清单补 `rehearsal-workspaces.mjs`。红证据 = 旧树 72a1b14 上单元套件 ERR_MODULE_NOT_FOUND（unit-red.log）+ 静态钉对 72a1b14 blob 探针全红（static-pin-red.log，不执行旧驱动——行为红会重写真实工作区，恰是本缺陷） |
| `8f00057`（隔离轮 3，I4） | I4 排查命中 `scripts/verify-settlement-site-real.mjs`（复制生产 state 文件且启动候选）接线同一隔离层（前缀收集 + 重写 + 0600 隔离 state + candidate/rollback 两处 boot 前 `assertBootIsolated`，`site.isolation` 落盘）；其余命中为实验/合成或只读守卫，无生产写路径（详见报告 I4 清单）；`scripts/release/loader-boundary-rehearsal.mjs` 属 scripts/release/** 范围外（且从操作者传入的离线备份启动，非活生产）→ 已向协调者标记 |
| 隔离轮手册提交（本提交） | 本节 §11.1 链表四行 + §11.3 的「真实工作区隔离」段（doc-only） | |
| `8fcc28f`（隔离轮 4） | 锚嵌套层级修正 + 全残留一次列全：真实形状是 `nativeSessions[<key>].anchor.workspacePath`（wrapper `{anchor, terminalHandle}`，src/runtime.mjs:3857），首版重写看高一层、计数为 0 仍拒；`assertRehearsalIsolated` 改为收集**全部**违规字段路径一次性列出（只报首条则每条残留都要单独跑一次才能诊断） |
| `9918368`（隔离轮 5） | 重写改为**单一等值保持全局映射**：每个被解析的原路径认领 `<workRoot>/projects/<序号>-<安全名>/<原名>`（项目面先认领目录，message-only 路径对同一映射解析，无主落 `unclaimed/`，基名冲突加 -2/-3），同原路径重写后仍相同——target≡project、anchor≡project、message 路由在项目路径上这些生产路径等值全部保持，替换首版按字段拆目录破坏等值的形状；第四真实面 `messages[].target.workspacePath`（src/runtime.mjs targetProject 由它构建生效项目）纳入；锚 transcriptPath 保持逐字只读引用（披露） |
| `fd69bd6`（隔离轮 6） | 第五真实面 `messages[].attachment.path`（src/runtime.mjs:3356）：按最长原工作区前缀归属所属项目目录 `attachments/<原名>`；文件本体不物化、state 里真实 sha256 保留——重投递读会 ENOENT（披露失真）；归属对原 state 解析、写落在克隆（输入不被修改，钉死） |
| `cffbdc9`（隔离轮 7） | 第六面类封闭于通用层：`messages[].nativeAlert.sessionAnchor.workspacePath` 及同形状随 `deliveries[]` 的 target/sessionAnchor 证明（src/runtime.mjs:3725/:2504/:2506/:4681）——枚举面认领映射后对整个克隆深走，凡与已认领原路径**精确相等**的字符串一律经同一映射重写，现有与未来的精确拷贝载体按构造收敛；非路径字符串（transcriptPath、digest、文本）不动（钉死） |
| `2be54ff`（隔离轮 8） | 隔离改写的驱动侧连带：p3 夹具烤进 main.mjs 的 routing handoff 原只重指 anchorDigest，activationsDigest 仍是生产值——六个锚项目 activation 携带 `workspaceRealpath = /Users/shuli/orca/projects/Cingcing`（workspacePath 的精确拷贝，被通用层一并重写），pilotHandoff 每次启动对活快照重推导即拒「Owner pilot route is not formally closed as recorded」，p2-copy 启动死于「writer fixed the synthetic claude ledger」断言（隔离前两侧字节相同、巧合成立）。修 = routing 桥与既有 anchorDigest 同步重指 `activationsDigest: dAct`（与 bridged Core entry、重推导的 managedClaudeHandover 记录同源）；`declarations.p3Fixture` 披露同步。红 = /tmp/rr-iso-logs/iso-red6.log（新静态钉 1 红）；行为绿 = /tmp/rr-iso-logs/p3diag/repro9-{stdout,report.json}：`--p3-only` 全 24 步 exit 0，报告 isolation {productionPathsAbsent:true, projects:9, nativeSessionAnchors:9, messageTargets:852, messageAttachments:66, nativeAlertAnchors:15, createdWorkspaces:9, gitFailed:[]} |
| 隔离轮手册提交 2（本提交） | 本节链表五行 + §11.3 隔离段对准当前重写形状（doc-only） | |

### 11.2 跨世代门（详见 §10.2 1j）

P1 链的 pin 推导要求生产 tail 仍 enabled。生产 state 恰为「试点已结清 + 其 tail route blocked/closed」
的落定签名时，任何非 `--p3-only` 的链调用在有合法一次性克隆的前提下于四文件拷贝与任何合成站点写入
之前拒：stderr 恰一行「P1 chain needs a pre-settlement production state; this site is post-cutover —
use --p3-only」+ 退出码 4 + 0600 门报告 `{tailEnabledAtPinDerivation:false, settledAt,
evaluatedStateJsonSha256}`。门在克隆质量守卫之后；只拒该恰一签名；`--p3-only` 跳过本门（它就是跨世代
路径）。测试侧只在三个站点用例把该退出码 + 逐字行映射为 t.skip（附原因）；其余失败仍红。
修复轮 R7（`0decf26`）把门的**谓词**抽成可导入纯模块 `scripts/rehearsal/p3-cross-generation-gate.mjs`
（只 import node:crypto；approval id 是参数——拷出驱动无 src/ 也能加载，照常在克隆质量守卫上拒），
单元钉 `test/claude-p3-cross-generation-gate.test.mjs`（10 例：落定签名三字段报告、七种 pre-settlement
null 形、路由须双匹配、坏字节抛、模块纯性、驱动机制源钉、行为套件门行逐字节一致）；driver 只留机制
（一行 stderr、exit 4、0600 报告），行为钉不变。披露：驱动烤进夹具的 `inEffect`（driver :1169，手写
`{decidedAt, notBefore}`）是对「切换后 P2 记录形状」的既有形状建模，不是 P3 prepare 的产物——真实站点上
P3 prepare 的 handover 记录由 `rederiveSuccessorHandover` 从当前 Core 现场重派生
（`scripts/release/claude-handover-predecessor.mjs:220`，inEffect 于 :235），不读这份手写值。

### 11.3 `--p3-only` 预演（24 步全绿；克隆内 stage、合成宿主、生产只读）

「P2 生效中」夹具由驱动代码从生产只读面构建：四 state 文件字节副本 + 生产 P2 stage
（`p2-handover-43ff618`）副本，经披露的机械桥接（完整清单见报告 `declarations.p3Fixture`）：
锚 ledgerFileId 重指副本账本、Core settlement 随锚、Core handover entry 重锚 D' 且**剥离为恰好四个
entry 键**（生产重发收据带 receipt 级附加键，Core 校验拒）、main.mjs 内烤的 routing handoff anchorDigest
同步重指 D'（pilotHandoff 每次启动对活账本重推导）、site 记录为合成站点重推导、candidate/rollback
main.mjs 以被测克隆经 `bundleOwnerPair` 重打包并**重钉 artifacts.json 的两份 manifest**（verifyManifests
在 record-candidate/verify/seal 都对照它，prepare 钉自己构建的包同理）、prepared.json/stopped-backup
重指、四候选记录与 switched 收据删去由真实步骤重写、零命中扫描（三份逐字生产副本豁免）、生产 P2 stage
树与 releases 顶层列表前后普查钉死。shim 以 `startAvailable:false` + 携带 handover 服务快照（对齐
main.mjs `ownerPilotStartAvailable: !handover` 的换装后写者先例，switch 的 inEffect 分支对活写者运行）。
零命中扫描按**文件名/目录名**豁免（artifacts.json / state.json / credential-intents.json，以及名为
candidate / rollback / retired-predecessor 的目录），针不含生产工作区前缀。

**真实工作区隔离（发布级修复，Codex 复核第 4 轮 §Q6）**：上述字节副本里的生产 `state.json`
逐字携带真实项目的 `projects[].workspacePath` / `connectionWorkspacePath` /
`targets[].workspacePath`，而被启动候选的 Runtime 会在每次启动时对这些路径写连接文件
（`src/runtime.mjs` `writeConnection` → `writeConnectionFile`：`<workspacePath>/.cingcing/` 下的
`connection.json`、`.gitignore` 与 git `info/exclude`）——隔离层落地前，行为套件每跑一次就把全部
真实项目目录的连接文件覆盖一遍。因此规则是：**预演复制生产 state 后，夹具必须把 projects /
targets / connectionWorkspacePath 的 workspacePath 重写到预演私有 work root，并在每次启动候选
之前断言 state 中不再解析任何真实工作区、生产 stateDir 或真实 HOME 路径；预演通过不代表未写入
真实目录——以预演报告的 `isolation` 记录为准。** 落地形态：`scripts/rehearsal/rehearsal-workspaces.mjs`
（只 import node 内置模块，拷出驱动无仓库也能加载）；两条复制链（P1/P2 链与 `--p3-only` 链）都在
写回 state.json **之前**调用重写。重写是**单一等值保持全局映射**：每个被解析的原路径认领
`<workRoot>/projects/<序号>-<安全名>/<原名>`（项目面先认领目录，message-only 路径对同一映射解析，
无主落 `unclaimed/`，基名冲突加 -2/-3），同原路径重写后仍相同——target≡project、anchor≡project、
message 路由在项目路径上这些生产路径等值全部保持；输入 state 不被修改（钉死）。重写面 = 全部被
state 解析的工作区：`projects[].workspacePath` / `connectionWorkspacePath` / `targets[].workspacePath`、
嵌套的 `nativeSessions[<key>].anchor.workspacePath`（wrapper `{anchor, terminalHandle}`，
src/runtime.mjs:3857）、`messages[].target.workspacePath`（targetProject 由它构建生效项目）、
`messages[].attachment.path`（按最长原工作区前缀归属所属项目 `attachments/` 下；文件本体不物化、
state 里真实 sha256 保留——重投递读会 ENOENT，披露失真；**相对路径**的 attachment 无绝对前缀可
归属，直接落 `<workRoot>/unclaimed/<安全名>/<原名>` 绝对路径——src/attachments.mjs:81 用
`resolve(project.workspacePath, path)` 按生效项目工作区解析，隔离前该形状会按相对路径读到
真实项目树里的文件，隔离后只可能碰到假路径，ENOENT 披露不变），再加**通用精确匹配层**：枚举面认领映射后
对整个克隆深走，凡与已认领原路径**精确相等**的字符串（nativeAlert sessionAnchor、delivery
target/sessionAnchor 证明及未来载体）一律经同一映射重写；锚 `transcriptPath` 保持逐字只读引用（披露，
在禁前缀集之外）。
`boot()` 在每次 `startInstalledLoader` **之前**对磁盘上的当前 state 重跑前缀断言（前缀 = 重写前全部
workspace 路径 + 生产 stateDir + 真实 HOME 的 `.local/share/cingcing`，按分隔符定界，`/a/b` 不误伤
`/a/bc`；违规字段路径全部一次列进拒绝消息；拒绝 = `report.isolation.lastRefusal` + 0600 报告照写 +
非零退出）；重写后的工作区是新建的
0700 git 仓库（连接文件的 git 排除路径属于被预演的行为；git 不可用→报告披露，绝不静默）。失真已
披露：重写工作区是空仓库而非真实项目树，路由/名册/账本数据仍真实。隔离改写有一条驱动侧连带
（`2be54ff`）：p3 夹具烤进 main.mjs 的 routing handoff 除 anchorDigest（D'）外还同步重指
`activationsDigest: dAct`——activation 携带 `workspaceRealpath`（workspacePath 的精确拷贝，被通用层
重写），pilotHandoff 每次启动对活快照重推导，生产 routing digest 改写后即拒「Owner pilot route is
not formally closed as recorded」（隔离前两侧字节相同，巧合被本修复打破）。同一层也接入
`scripts/verify-settlement-site-real.mjs`（它同样复制生产 state 并启动候选：拷贝 :245-247、
重写 + 0700 work root + 披露 :258-272、candidate/rollback 两处启动前 `assertBootIsolated`
:473/:702，`site.isolation` 落盘）。同类手工工具 `scripts/release/loader-boundary-rehearsal.mjs`
（`isolated` 模式）**已接入同一层**（RR 跟进轮 D9）：拷贝循环之后、任何读取之前先收集生产前缀
（raw state + 生产 stateDir）、把备份 state 的全部 workspace 重写进 lab 私有 work root
（`<lab>/home/rehearsal-workspaces`，0700，git init）、0600 写回 state.json，再物化工作区并以
隔离后的 state 计算 baseline；`start()` 包装了 `assertBootIsolated`（candidate/rollback/对抗第二实例
三处启动全部过门；state.json 从盘重读，拒绝时翻转 `productionPathsAbsent` + 记录 `lastRefusal` 并
先落盘报告再抛）；报告 0600 早写（boot 死也留下隔离记录）、结尾覆写（flag "w"）。行为钉 =
`test/claude-loader-boundary-isolation.test.mjs`（合成备份 + 桩化 startInstalledLoader，一次性拷贝
即删；真实 loader 不启动；红控制 = 去掉重写行则门在桩运行之前拒绝）。它仍只在授权实跑时以真实
切换日备份运行——本机依旧**不得以真实备份运行**（隔离层消除的是写真实项目目录的路径面，不是
备份本身的生产性）；隔离模块导出的纯函数（node 内建 only）保持双方共用。

24 步（每步真实 stage 调用，除非注明机械）：

```
p3-fixture → p2-copy-boot → p3-fixture-zero-hits → p2-copy-record-candidate →
p2-copy-switch → p2-copy-switch-again → p2-inspect-live → p3-prepare-red-control →
p3-prepare → p3-verify → p2-copy-archive → p3-seal → p3-live-chain（load→boot→record→
switch，switch 仍停在受信写者边界、无 decide 调用）→ p3-kill-quiesce（SIGKILL 对 → 围栏探针前
静默证明）→ inspect-same-host-refusal（predecessor_died_on_current_host，零写）→
host-swap-dead-rewrite（机械：新宿主世代由 runtimeId + 重写的死前身 hostPid 携带；活 host pid 不动
——candidateGeneration 钉 writer ppid）→ inspect-registration-refusal（死注册仍在，零写）→
inspect-dead → p4-prepare（--failed-stage，dead 模式）→ p4-verify（dead 分支）→ p3-archive →
p4-seal（残锁按内容改名退役为 stale-worker-lock.json）→ p4-live-chain → final（生产普查复核）
```

红对照（p3-prepare-red-control）：inspect 后翻转一个证据字节 → prepare 恰以「evidence changed since
inspect」拒零写；字节恢复后 digest 不变。

披露的合成宿主缓解：离线写者的 WS 重试环把 state.json 的连接标签打回 offline——每次 stage 调用前
applyHealth、flap 拒绝重试 ×2，另外四个读 state.json 的调用（record-candidate ×3、live verify）对
**驱动自己启动的**写者对 SIGSTOP/SIGCONT（`shimFacts.writerFreezes`；实现重试后仍竞输 flap 节奏
——run 28 连输三次——才升级为冻结；冻结后 flap 重试次数降为 0）。boot 的 loader stderr 经夹具的
`stderrPath` 捕获（[Cingcing] 诊断行可达）。

边界（与 §10.2 1j 同类）：宿主观测全 shim 合成；switch 的 Core 决定在 shim 边界拒绝（P3/P4 两次
switch 都是「verified in effect」分支——handover 已生效时的重录路径）；shim 恒拒 decide（意图已写、
无 switched 收据、Core 未动）；P3/P4 stage 全在一次性克隆内；生产只读且普查钉死；无飞书、无模型调用。

### 11.4 预演发现并修复的两个 stage verify 缺陷（真实切换日必踩）

两个缺陷都在 `b7d057b` 交付的 verifyLivePackage handover 分支里，由 `--p3-only` 预演的行为运行暴露
（该分支此前只有 S1 源钉，从未行为运行）：

1. **inventory 路径**：分支读 `join(dirname(handover.stage), "artifacts.json")` —— releases **父目录**
   （`handover.stage` 就是前身 stage 本身，不像 settled 分支的 oldRoot 是 candidate 目录）。任何 prepare
   都从不写 `<releases>/artifacts.json`，生产 P3 verify 同样会 ENOENT。红：预演 run 27（修复前树）。
   修复：读 `join(handover.stage, "artifacts.json")`（前身 stage 自己的 inventory——与 evidence 模块
   `fileSha256` 的取文件一致）。
2. **settled 分支未终结**：handover 分支通过后不 `return`，落进 settled 分支——P3 site 同时携带
   P2 传下的 `ownerPilotSettledCandidate`（指向 **P1** stage 的 pin，stage-owner-pilot.mjs prepare 时
   :939-943 记录、:645 原样携带）与 handover pin，于是 verify 又把 **P2** stage 的 artifacts.json sha
   去对 **P1** 记录的 `artifactsSha` ——构造上必不相等（生产同样必踩）。红：预演 run 29。修复：handover
   分支 `return`（b7d057b 提交语自称「PRIORITIZED OVER settled」——语义就应是终结；本提交落实它）。
   P3 verify 只裁决其直接前身（P2），不重裁 P1 stage。

两修复各带一个源钉用例（新测试文件末条），行为红即本节引用的两次预演运行；绿即 §11.3 的 24 步全绿。

夹具韧性同轮：`installed-loader-client.mjs` 的 ready 窗 12 s → 30 s（机器负载下插件完成整个离线 boot
超过 12 s，客户端先 SIGTERM——state.json 已显示 startup complete 而客户端已报「worker exited before
ready」，run 30）。boot 失败诊断照旧打印 worker 记录 + stderr 尾。

### 11.5 测试侧（test/claude-release-cli-sequence-rehearsal.test.mjs，3→11 条）

- 三个站点用例（整序绿 / 红对照 seal / 孤儿窗口）新增退出码 4 + 逐字门行 → t.skip 映射（生产已跨世代
  时以 skip 落地，链覆盖由 `--p3-only` 用例承担）。
- 新用例「--p3-only」：24 步全序 + 报告钉死（步骤名表、红对照拒语、p4-seal 的 staleLockRetired、
  inspect-dead 的 mode、approvalFingerprints 恰 [p2-copy, p3-candidate, p4-candidate]、final 的生产
  普查句）；生产 state.json / P2 stage 缺席的机器 skip 而不伪造。
- 新用例「shim snapshot 单元」：纯 node 起被检 shim——p3 腿（startAvailable:false + handover 字段）与
  默认腿（P1/P2 形状逐字节不变：start available、无 handover 字段）。
- 新用例「verify handover 分支源钉」：§11.4 两修复的正向源钉（读 predecessor stage 自身 inventory、
  无 dirname 残留、分支终结 return）。

红对照记录：两新链用例在 47d0612 前树各红（--p3-only 用例因门缺失收到整序输出而非门拒；
shim 用例因快照缺字段断言失败；/tmp/p3-red-run1.log）。提交 3 之后的首轮 committed-tree
suite（/tmp/p3-suite-green1.log）红在两处：test 9 因其克隆的 stage 工具尚无 §11.4 两修复
（提交 3 的内容本身，预期红）；test 11 的源钉切片上界取错函数（verifyRollbackState 在
verifyLivePackage **之前**——切片为空自红）。

随后的 /tmp/p3-suite-green2.log（树 3776567）暴露了**提交 3 测试文件自带的**两个缺陷，
构成本线 3b 提交（e4fdfd6）的行为红：其一，`--p3-only` 用例的四条报告断言读了驱动
record() 从不写入的 `.detail` 嵌套键——事实平铺在步骤对象上（`{ step, refusal, ... }`），
即使该轮驱动本身 24 步全绿、报告携带全部被钉字段，用例仍在首个访问器处死于
「Cannot read properties of undefined (reading 'refusal')」（缺陷**掩盖了一次通过的全序**，
而非相反）；其二，源钉切片上界在提交 3 落地的文件里仍是 verifyRollbackState——切片为空
自红。green2 = 6 过 / 2 红 / 3 skip。3b 修平铺访问 ×4 与切片上界
（verifyStartingJournal）；正式全绿 = /tmp/p3-suite-green3.log（树 e4fdfd6，11 条 /
8 过 / 0 红 / 3 skip，exit 0——skip 即 1/2/8 三个站点用例的门映射，`--p3-only` 用例、
shim snapshot 用例与源钉用例均绿）。

提交 3 讯息两处失实（不可 amend，此处订正）：「TESTS (3→10 cases)」为笔误（实际
11 条）；其把 green2 引为「Green」——green2 实为 3b 的红。

### 11.6 不证边界与后继

- 本预演的 dead 臂由机械 host-swap 重写构成（`host-swap-dead-rewrite` 披露：site/attempt/complete 的
  hostPid 与 hostProcess 改写为死写者世代、runtimeId 换代）——真实整机重启的替身，不是重启本身；
  真实死前驱的首次实跑在切换日。
- switch 仍是受信写者边界（inEffect 重录分支首次在 CLI 层全序运行，但 Core 决定本身仍只在真句柄套件
  覆盖）。
- seal-rollback / reconcile / close 在 1.4.281 上仍缺真实实跑（§9 不变）；`prepare-after-handover`
  的首次真实运行 = 下一次换代切换日。
- **`--confirm` 绑定的是摘要，不是文件实例**（RR 跟进轮 D10-4）：`--confirm` = inspect 时刻
  8 个证据文件（STAGE_FILES，`scripts/release/claude-handover-predecessor.mjs:42-51`）十六身份字段
  规范化 JSON 的 sha256；通过「evidence changed since inspect」门（`scripts/stage-owner-pilot.mjs:613`）
  之后，prepare 仍**按路径**从盘重读后继/前身输入（candidate-complete.json / site.json / prepared.json，
  `:615-626`），verify 的 handover 分支重算前身证据——复核的是值，不是「同一文件实例」的证明
  （实例绑定另有 dev/ino/birthtime 的 identity 面）。
- **dead PID 判定依赖 `ps -ww`**（RR 跟进轮 D10-5）：退出判定走 `process.kill(pid, 0)` + `/bin/ps -ww`
  的 ppid / lstart / command 三元组（`exited()` / `originalProcess`）；EPERM（杀不了的探询）→ 保守按
  未死处理（`69d89f3` 起 `exited()` EPERM→false）；ps 看不见的 pid（行缺失 = 无记录行）按 dead 臂的
  「无记录行拒 / 异命令行 = pid 复用接受并报告 `pid_reused`」处置（§11.1 `69d89f3` 行）。
- **跨世代门只认落定签名**（RR 跟进轮 D10-6，核对既有句不改）：§11.2 已载——只拒「合法结算 +
  自有尾路由 blocked/closed」恰一签名，生产已结算站点只能经 `--p3-only`。
- 生产 P2 stage（`p2-handover-43ff618`）与 releases 列表在预演前后普查钉死不变；生产 state 四文件
  只读副本、用后不留。
- 预演夹具的 Claude 账本是合成的（夹具删除 state.claudeLedger），既有固定账本跨世代存活只有单元覆盖
  （test/claude-ledger-identity.test.mjs :340 / :295 / :436）。
