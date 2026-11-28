# Claude 私聊切换/回退运行手册（C 线：隔离切换顺序、状态异常、验收清单）

适用范围：普通服务 → 配对候选（Claude 私聊切换）→ 配对回退 → 对账，由单执行者按序执行。
基线：代码树 `33bbd2e`（含 `b9c681d`），证据分支 `shuli/claude-release-rehearsal`。
本手册只写隔离环境已实测、或可按发布器代码静态核对的步骤。真实宿主（loader、批准、真实 `orca`
CLI）归 A 线；同库回退的独立复验归 B 线；生产切换另走当前宿主获准的流程，本手册不授权任何生产动作。

## 1. 隔离证据（33bbd2e，全部不触宿主、飞书、生产站点）

| 用例 | 证明什么 | 结果 |
|---|---|---|
| `test/cutover-connections.test.mjs`（6） | 连接保护原则（纯函数 `scripts/release/cutover-connections.mjs`）：目标须有同代真实连接；保护集合 = prepare ∪ 停机前两次受信观测中实际就绪者 ∪ 目标；完整活跃名单逐 ID 核对；启动前已离线者单列不承诺；九个全在保护集合则要求全恢复 | 通过 |
| `test/claude-handover-switch-receipt.test.mjs`（1） | 切换回执 `claude-handover-switched.json` 未落到 stage：重跑在写入前拒绝（`owner_pilot_handover_in_effect`），`record-candidate` 无回执不接受（`PILOT_START_UNAVAILABLE`）；仅凭 Core 记录与写者视图对账即可补发回执，决定不重复、账本字节不变；与写者视图不符的回执不接受 | 通过 |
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
  动作：`prepare*`、`verify`、`verify-packages`、`verify-rollback-state`、`seal`、`record-candidate`、
  `observe-before-rollback`、`switch-claude-handover`、`seal-rollback`、`reconcile`。
- 配对包由 `prepare` 从同一代码树构建：候选 `<stage>/candidate`（入口 `scripts/release/owner-pilot-entry.mjs`），
  回退 `<stage>/rollback`（入口 `scripts/release/owner-pilot-fallback.mjs`，schema 6 时调用普通入口）。
- 两份账本：Core 的 `conversations.sqlite`（持久记录在 `state.json`）；Claude 的 `managed-claude.sqlite`
  （claim、投递、回执）。停机备份与回退守卫只覆盖 Core 的 `state.json`、`conversations.sqlite`、
  `credential-intents.json`（`scripts/stage-owner-pilot.mjs:793`、`:1085`，`scripts/release/owner-pilot-site.mjs:286-295`）。
- 切换决定只由受信写者在 `switch-claude-handover` 一步做出并写入 Core（`ownerPilotClaudeHandover`）；
  回执 `claude-handover-switched.json` 是派生记录。

## 3. 回退包裁定（协调线 2026-11-28）

- 旧 r13 普通包（`r13-diagnostics-280/ordinary`，772e40f）**取消**作为候选写入后的回退目标：该树没有任何
  Claude 代码，锚项目私聊在回退期间全部走普通路径且无账本去重（B 线与 C 线各自独立复现）。
- 回退目标取候选谱系自带的 `<stage>/rollback`：明确禁用本次切换的 Claude 路由，保留只读 claim/记录围栏。
  该构件目前**不能记通过**，缺口见 §6 的 R1、R2、R3。
- 只有该构件不能满足时，才考虑对 R13 做最小适配（那是新包身份，需重新批准）。

## 4. 切换顺序（单执行者）

每一步写明输入、输出、通过条件；任一停止信号（§5）出现即停，按该步的“回退点”回到上一个已证实状态。

### 0. 前置核对（只读）

- 输入：`orca status`、`orca plugin list`、`<stateDir>/worker.lock`、r13 回执（`release-site.json`、`verified-baseline.json`）。
- 核对：宿主进程与 runtimeId 未变；已注册插件是现网普通包 `r13-diagnostics-280/ordinary`；
  `worker.lock` 的 pid 仍存活且其命令行以 loader 结尾；唯一 Context 子进程；SQLite 无第二写者（lsof）。
  期望值取自 r13 回执：loader
  `3d2b34dc2be03ccfc0e5626f9d08a8cb8ba02160b458a23f7df275744ad51c3c`，app.asar
  `d31765857e93329a0d23fa63d0bced93ed1f94f3283a2e1f19fe5cf8e8102d5c`，Orca 1.4.280，runtimeId
  `871c7b4a-0557-4363-9e48-4d784144a758`，sqliteId `16777234/20003217/1794560851365693092`，9 个活跃项目。
- 停：任何一项与回执不符；`managed-claude.sqlite` 已存在（现网普通包从未创建它）。
- 注意：R12 候选曾因宿主升级后 hostPid 变化被入口拒绝（“Unexpected production owner pilot loader”）；宿主重启即需重新 prepare。

### 1. prepare（只读于现网）

- 命令：`node scripts/stage-owner-pilot.mjs <prepare 动作> <新 stage 目录> --managed-claude-proposal <claude-proposal.json 绝对路径>`。
  `<prepare 动作>` 取 A 线为 1.4.280 普通前任补的那一个（§6 的 P1–P3 修复前，现有动作都会拒绝现网前任）。
- 前置：工作树干净；stage 位于 `<repo>/.superpowers/releases` 之下；旧写者唯一。
- 输出：`site.json`、`artifacts.json`、`prepared.json`，候选与回退两个包目录。
- 通过条件：提案派生成功（`claudeHandoverProposal`：锚 `ownerPilotLedger` 在、试点已结算、原路由已正式关闭）；
  记录本次 prepare 时的连接观测（供 §4.3 的保护集合）。
- 通过条件（裁定 `msg_dd916876144b`，冻结前必过）：证明站点只存在本轮目标的 Claude 绑定——可信选择文件
  （`claude-routing.json`）、Core 记录与待保留状态（两库）一致。发现其它既有或历史可能有 claim 的 Claude
  绑定且守卫不能保护 → 拒绝本次配对发布并报告；其它普通项目不受影响。这只是证据不足时的发布前置，
  不是产品的全局单项目限制。建议把证明结果写入 `site.json`，供 seal / seal-rollback 核对。
- 回退点：无（未触碰现网）；删除 stage 目录即可。

### 2. verify（只读）

- 命令：`node scripts/stage-owner-pilot.mjs verify <stage 目录>`。
- 通过条件：清单摘要一致、宿主身份未变、前任写者仍是记录的那一个、提案的试点启动可用。

### 3. 停机前健康检查

- 目标项目（本轮切换私聊所用项目）必须有同代真实连接：Core 标签 `connected` 且 live transport
  `available/connected`，且 transport 代号一致（`projectConnection`）。只有标签没有 live transport 视为未知，不算连接。
- 保护集合 = 目标 ∪ prepare 时实际就绪者 ∪ 停机前最后一次受信观测中实际就绪者；完整活跃名单逐 ID 核对，
  多一个少一个都拒绝（`cutover_roster_changed`）。
- 启动前已离线或无法证明的项目单列（`offlineAtStart` / `unknownAtStart`），本轮恢复不承诺它们。
- 三例已演练：目标先断 → `cutover_target_unavailable`，整体不动；受保护的非目标未恢复 →
  `cutover_connections_unrecovered` 并点名；原离线项状态可见、不拒绝。

### 4. 卸载现网普通包（操作者动作，需批准）

- 命令：`orca plugin dev unload <r13-diagnostics-280/ordinary> --json`。
- 通过条件：Main 与 Context 进程均已退出（`assertPredecessorsExited`）；`worker.lock` 已释放；
  `conversations.sqlite` 无 `-wal/-shm/-journal`；lsof 无持有者；`conversations.sqlite.owner.sqlite` 仍在。
- 停：旧写者未退出、锁仍在（`Legacy writer lock still present`、`A previous SQLite writer is still open`）。
- 回退点：重新 `orca plugin dev load <r13 ordinary> --approve <指纹>`，同内容身份（r13 回执记录的做法）。

### 5. seal（停机后、加载候选前）

- 命令：`node scripts/stage-owner-pilot.mjs seal <stage 目录> --stable-administrator-inputs --no-independent-config-server`。
- 输出：`<stage>/stopped-backup/{state.json,conversations.sqlite,credential-intents.json,handoff.json}`。
- 通过条件：`checkQuiescentHost` 全过（插件未注册、前任已退出、原目录已归档、无 SQLite 写者、无锁）；
  审计平衡；受限可执行文件 pin 一致；schema 与批准范围未变；备份期间状态未变。
- 停：`Old plugin root is still registered`、`Original Main/Context exit unconfirmed`、`State changed during backup`。
- 已知缺口 R3（冻结前必须通过，裁定 `msg_dd916876144b`）：`managed-claude.sqlite` 不在备份内（现网此刻本就没有它；
  候选运行后才会有）。seal 与 seal-rollback 都要核对两库的实际身份、只读完整性/结构与保留证据，不只看大小。

### 6. 归档原插件目录（手工，与 A 线核对）

- 把原插件目录改名为 `<stage>/retired-prepilot-root`，原路径只留 `cli.mjs` 桥（`retiredPluginRoot`：
  原路径不得再含 `orca-plugin.json` / `main.mjs`，`cli.mjs` 哈希须与 `site.json` 的 `cliHash` 一致）。
- 停：`Original approved path can still be a plugin`、`Original Core/Context directory changed`。

### 7. 加载候选并批准（操作者动作，需批准）

- 命令：`orca plugin dev load <stage>/candidate --json` → 退出码 3 `approval_required` →
  操作者 `--approve <候选指纹>`。
- 候选入口守卫顺序（`scripts/release/owner-pilot-entry.mjs`）：loader 身份 → 宿主 → 前任退出 → 原目录归档 →
  交接回执 → 审计 → 清单 → 账本身份与受限可执行文件 → 写者排他 → 备份哈希 → 一次性 `candidate-attempt.json`。
- 停：候选无法启动（任一守卫拒绝，或 `candidate-attempt.json` 已存在）；账本身份不符。
- 回退点：在候选未做任何写入前，卸载候选，按 §4.4 的回退点恢复 r13。**候选一旦写入 Claude 账本，
  回退目标只能是 `<stage>/rollback`（§3）。**

### 8. record-candidate

- 命令：`node scripts/stage-owner-pilot.mjs record-candidate <stage 目录>`。
- 前置：`candidate-attempt.json` 在；启动完成；连接满足 §4.3 的保护判定。
- 输出：`candidate-writer.json`、`candidate-complete.json`（记录唯一已核验写者）。
- 停：存在第二个写者；受保护连接未全部恢复；名单变化。

### 9. switch-claude-handover（受信写者决定，一次性）

- 命令：`node scripts/stage-owner-pilot.mjs switch-claude-handover <stage 目录>`。
- 流程：`claudeHandoverSwitchRefusal`（候选在位、未切换、绑定未变、试点已结算、写者视图一致）→
  `orca plugin dev request <stage>/candidate decide-owner-pilot-claude-handover --data {projectId}` →
  `claudeHandoverSwitchReceiptRefusal` → 写 `<stage>/claude-handover-switched.json`。
- 停：任一 `CLAUDE_HANDOVER_*`、`PILOT_START_UNAVAILABLE`；写者返回已生效但没有回执
  （`owner_pilot_handover_in_effect`）——此时**不得重跑决定**，只允许对账补发回执（见 §6 的 R4）。

### 10. 切换后健康检查

- 快照：`ownerPilotStartAvailable:false`；`ownerPilotClaudeHandover` 带 `decidedAt/notBefore`；
  仅目标项目的路由为 composed；其它项目仍走普通路径并能收发。
- 目标私聊：新消息进入 Claude 路由（有 claim），不进普通终端。
- 停：非目标项目收发失败；出现第二条 Claude 路由或目标以外被围栏。

### 11. 回退

1. `orca plugin dev unload <stage>/candidate --json`；等 Main/Context 退出、`worker.lock` 释放、无 `-wal/-shm`。
2. `node scripts/stage-owner-pilot.mjs seal-rollback <stage 目录>` → `<stage>/postpilot-backup/`
   与 `handoff.json`（`attempted:true`、`schema:6`；要求候选发布树干净）。停：写者未退出、账本被改。
   核对两库（`conversations.sqlite`、`managed-claude.sqlite`）的实际身份、只读完整性/结构与保留证据
   （Claude 行、sent/uncertain 处置），不只看文件大小。
3. 把候选目录改名为 `<stage>/retired-pilot-root`，原路径留 `cli.mjs` 桥。
4. `orca plugin dev load <stage>/rollback --json` → `approval_required` → 操作者批准。
5. 回退入口守卫（`scripts/release/owner-pilot-fallback.mjs`）：loader、宿主、前任退出、归档、交接回执、
   审计、凭据日志、HOME；写者排他后打开同一账本。停：任一拒绝（拒绝不留锁、不写文件）。
   R3：Core 记录点名的 Claude 账本缺失 / 不可读 / 非库 / 原地截断 / 身份不符 → 拒绝，不静默采用（§6 R3）。
6. `node scripts/stage-owner-pilot.mjs reconcile <stage 目录>`：回退快照启动完成；Core 前缀核对
   （uncertain/sent 处置不变）、SQLite 行核对；输出 `{schema, sameFile, sourceIdsPreserved, postCutoverCoreMessages,
   handoffQueued, handoffUncertain}`。只读报告，不改任何状态。

### 12. 回退后健康检查

- 原绑定：目标私聊的新来源经 Orca CLI 送到原终端（普通路径）。
- 未知投递：uncertain 保持 uncertain，不重发；只有能关联同一投递与目标的权威回执才可对账，
  UUID/时间/文案在远端不可见时维持未知、不改原状态。
- 旧去重：候选期间已认领的来源重投时不进普通路径。
- 其它项目照常；没有被误停的其它 Claude 路由。
- 账本对照按 §8.2 的口径：加载前 Claude 账本与停机快照字节级一致；运行后与重启后只判行级一致
  （变更页只有头部页是正常的，整库 sha 不同不算红）。
- 重启回退包一次，以上各项仍成立。

## 5. 停止信号汇总

| 信号 | 判定 | 处置 |
|---|---|---|
| 候选无法启动 | 入口任一守卫拒绝；`candidate-attempt.json` 已存在 | 卸载候选；候选未写入前恢复 r13，已写入后用 `<stage>/rollback` |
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

- P1 `scripts/release/owner-pilot-site.mjs:198-209` `assertHost`：app.asar 只认 `a151f9da…`（R8 恢复/R9/R10）
  或 `0a779c1c…`；1.4.280 是 `d3176585…` → 所有生成入口与 prepare/verify/switch/record/seal/reconcile 报
  “Orca host/build changed since staging”。
- P2 `scripts/stage-owner-pilot.mjs:547-549`：`appVersion` 只认 1.4.278 / 1.4.267 → “Unexpected running publish host”。
- P3 前任形态：非原子 v6 路径要求前任是 `owner-pilot-v5-r4/rollback`（`:340-342` “Expected the R4 ordinary v6 writer”）；
  现网 `r13-diagnostics-280/ordinary` 不被识别。需要一个面向普通前任的 prepare 动作，以
  `release-site.json` / `verified-baseline.json` 核对前任包。
- R1 `scripts/release/owner-pilot-fallback.mjs:91`：`legacy(host, { claudeSelectionFile: false })` 的 `legacy`
  是 `src/main.mjs:264-266` 的默认导出 `activate(orca)`，它调用 `activatePlugin(orca)`，第二参数被丢弃。
  实测：真实打包的正式回退入口对残留 `claude-routing.json` 仍为已回退目标重组路由并回复。
  最窄修复：回退入口 `import { activatePlugin }` 并调用 `activatePlugin(host, { claudeSelectionFile: false })`。
- R2 “无其它 Claude 路由误停”：整份禁用选择文件会连带停掉另一项目的独立路由。需按 Core 记录点名的
  切换目标过滤选择文件（只去掉本次切换的项目）；产品入口已证该形态可行（`test/claude-paired-rollback.test.mjs`
  「rollback scope …」）。验收：两条 `todo` 的 acceptance 用例转绿后去掉 `todo`。
  B 线复核（33bbd2e，进程内替身层，`msg_bf34924bc283`）：残留选择文件同时点名目标 p 与独立项目 q 时，
  形态①（现正式回退入口）两条路由都被重组（q 未被误停，但 p 被重组即 R1）；形态②（整份不读选择文件）
  q 的路由不再组装、q 的新来源落到普通路径（q 的 Claude 路由被整份停掉），q 的旧 claim 仍被拒。
  所以 R1 的最窄修复单独上线不满足“无其它 Claude 路由误停”，R1 与 R2 必须一起验收。
- R3 回退守卫不覆盖 `managed-claude.sqlite`：停机备份与 `assertBackup` 只含 Core 三文件；账本缺失时回退入口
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
    null、不查 Core 记录（`src/managed-claude-routing.mjs:968-969`），record-only 围栏只覆盖记录点名的
    项目（`src/main.mjs:689-690`）。不写成可接受限制，按首站真实范围处理：prepare 证明只有本轮目标的
    Claude 绑定，发现其它可能有 claim 的绑定且守卫不能保护 → 拒绝本次配对发布并报告（§4.1、§8.1）；
    不给产品增加全局单项目限制。q 红例保留：A 的目标过滤能保护可信独立路由后，该反例才可通过。
  B 线的打包回退入口进程层与真实 loader 层仍在进行，另行回报。
- R4 切换回执无对账补发入口：回执丢失后发布器只会拒绝重跑，没有只读的补发动作。
  `test/claude-handover-switch-receipt.test.mjs` 已证对账补发可行（`claudeHandoverSwitchReceiptRefusal` 接受
  Core 记录与写者视图一致的重发回执）。建议增加只读的 `reconcile-switch-receipt`。
- R5 连接保护未接入发布器：`scripts/release/cutover-connections.mjs` 已备好纯函数与三例演练。接线建议：
  prepare 把 `connectedAtPrepare` / `offlineAtPrepare` 写入 `site.json`；seal 已为 R7–R11 写
  `connectedBeforeStop`，普通前任也写；verify 与 record-candidate 调用
  `cutoverConnections({ roster: activeProjects, target: projectId, prepare, preStop, now })`，
  替代普通前任目前回退到的 `assertPilotConnections`（全体活跃项目必须 connected）。

## 7. 复跑清单

- [ ] 代码树 = 冻结 SHA（含 33bbd2e），工作树干净，`node_modules` 已按锁文件安装。
- [ ] `node --test test/cutover-connections.test.mjs test/claude-handover-switch-receipt.test.mjs`（7，通过）。
- [ ] `node --test test/claude-paired-rollback.test.mjs`（5，通过）。
- [ ] `CINGCING_OLD_ORDINARY_ROOT=… node --test test/claude-paired-fallback-entry.test.mjs`
      （7：5 通过 + 2 todo；R1/R2 修复后 7 通过）。
- [ ] A 线：真实 loader / 批准 / 1.4.280 宿主观测回执（本手册未覆盖）。
- [ ] B 线：同库回退与旧回执独立复验（“Core 记录在、账本缺失/被替换”一例进程内替身层已有，见 §6 R3；
      打包回退入口进程层与真实 loader 层待回报）。
- [ ] q 红例仍在（B 线 `om_q1`，§8.1）：未通过是预期；转绿只在 A 的目标过滤能保护可信独立路由之后。
- [ ] 计量口径（B 线进程层）：共享站点里旧来源重投换新 event id（账本保护按 message id）；“被服务”只认
      终端输入里“新消息”JSON 对象本身的文本，owner 提示词引用的聊天历史不算。
- [ ] 修复项定向用例：账本失配保护、排队消息（33bbd2e）各自的用例，由对应修复线给出。
- [ ] 一次完整预演：§4 的 0 → 12，在同一 SHA、同一隔离站点上连续执行，归档每步回执。
- [ ] 归档：候选与回退包摘要、宿主回执、账本对照（`reconcile` 输出）、本手册 §1 的测试输出。

## 8. 候选冻结条件与最终 SHA 验收项（D 线）

### 8.1 候选冻结条件（冻结 SHA 前必须满足；裁定 `msg_dd916876144b`，门槛按协调线命名 G1/G2）

- [ ] G1 “应用未按范围停用”（= R1 + R2）：打包回退入口 `owner-pilot-fallback.mjs:91` 传的
      `{claudeSelectionFile:false}` 被 `src/main.mjs:264-266` 默认导出丢弃。生产形态（候选靠选择文件装配、
      该文件残留）下回退不是“挂起”：旧 sent/uncertain 重投虽仍被账本拒绝（duplicate），锚私聊的新来源却继续
      跑 Claude 轮。门槛：回退后本轮目标的任何来源都不进 Claude 轮，可信独立路由不被误停（§8.2 两条
      acceptance 用例转绿）。
- [ ] G2 “坏账本触发整站失败/静默初始化”（= R3）：选择文件在时，mode 000 → 激活失败 “unable to open
      database file”（非 typed 拒绝，全站项目停）；非库垃圾 → “file is not a database”；原 inode 清空 →
      静默采纳为新库，旧已答复来源重跑。选择文件不在时三种坏文件都只围栏锚私聊（记录围栏），其它项目照常。
      门槛：丢库后曾认领来源落普通路径不是可接受限制；坏账本不得造成整站激活失败或静默初始化，须在入口
      加载前被拒绝且不留锁、不写文件，其它项目照常。产品线已接手（B 线 `msg_6acbd739cbc9`）。
- [ ] prepare 证明站点只存在本轮目标的 Claude 绑定（可信选择文件 + Core + 待保留状态）；发现其它既有或
      历史可能有 claim 的 Claude 绑定且守卫不能保护 → 拒绝本次配对发布并报告，其它普通项目不受影响。
      只是证据不足时的发布前置，不是产品的全局单项目限制。
- [ ] seal 与 seal-rollback 核对两库的实际身份、只读完整性/结构与保留证据，不只看文件大小。
- [ ] q 红例保留（`om_q1`，R3 交叉例，排在进程层用例最后）：只有 A 的目标过滤能保护可信独立路由时，
      才让它通过该反例。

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

- 真实 loader 对候选/回退入口的加载与拒绝（本手册只有替身与静态结论）。
- `orca plugin dev load/unload`、`approval_required` 与 `--approve` 的真实回执（操作者动作）。
- 1.4.280 宿主下 P1–P3 修复后的 prepare/verify/seal 实跑。
- 生产九个活跃项目的真实连接恢复观测（隔离环境只有纸面站点）。
