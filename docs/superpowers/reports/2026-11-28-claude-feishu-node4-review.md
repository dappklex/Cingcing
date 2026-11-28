# Claude 飞书私聊路由节点 4 独立审查

## 范围与方法

审查 `e48c249..855a67a`（`56e94e6` 接入托管私聊路由，`855a67a` 经产品入口证明）。所有用例走真实 `activatePlugin` 入口（源码与 `CINGCING_CLAUDE_TEST_ENTRY=dist/cingcing/main.mjs` 打包入口各跑一遍），使用本机 Claude Code 2.1.81、回环模型夹具与飞书 SDK 替身，不触真实模型、飞书或生产写入。反例套件 `test/claude-routing-review.test.mjs` 与夹具 `test/fixtures/claude-crash-worker.mjs` 已提交为 `0b6ee44`，`11b8663`/`57e720a` 补上断线（S5）与带 in-flight 轮次停用（S6）两条已验证行为，S7 一并加入发送器换代反例。共 21 个用例：14 个 `REVIEW-FACT` 通过，其中 8 个（S1、S1b、S2、S3、S4、S7、错误选择、B1）通过即缺陷已复现，6 个（owner/会话绑定与跨项目、回执丢失、S5、S6 及其对照、S7 对照）记录正确或良性行为、修复后必须继续通过；7 个 todo 的 `desired` 用例写明上线期望，去掉 todo 标志后必须通过。`test/claude-atomic-suspend-review.test.mjs`（`620c314`，按 8bbf2c6 改写于 `06606d0`）用真实 `createAtomicPlugin` 加隔离飞书替身另加 9 个用例，钉住 atomic 挂起边界（见“501db7c 增量”与“8bbf2c6 独立复验”）。

复跑：`node --test --test-force-exit test/claude-routing-review.test.mjs` 与 `node --test --test-force-exit test/claude-atomic-suspend-review.test.mjs`；912b94f 之后另加 `test/claude-pilot-handoff-review.test.mjs`、`test/claude-pilot-handover-entry-review.test.mjs`（入口级，需本机 CLI）、`node --experimental-sqlite --test test/pilot-settlement-review.test.mjs`（59f8603 之后）与 `test/claude-handover-switch-review.test.mjs`（1d90e4c 之后）。各修订一律 `--test-concurrency=1` 串行，并行结果只作参考。基线：既有回归 703/703，入口用例 3/3（源码与打包），`claude-managed` 9/9，打包通过。

## 入口核对

- Claude 选择文件只在 `composePlugin` 的 `!atomic` 分支读取（`src/main.mjs:583-607`），先于 Runtime 构造。现网组合走 `createAtomicPlugin`，没有任何 Claude 路由通道；打包入口 `owner-pilot-entry.mjs`、`bundle-owner-pair.mjs` 同样没有。因此 855a67a 原样上线对现网零影响，同时也不可达：B1 已确认是节点 5 阻断。
- 不存在可验证的“同库单项目”原子接线路径：唯一能组合路由的入口是非原子的 `activatePlugin`。
- 选择文件只校验 JSON 形状（`src/main.mjs:230-253`），不 stat 模式或 owner：0666 的文件照常组合路由（S3 已复现；owner 未核对是代码事实，本机未换用户复现）。状态目录 0700 是唯一保护。

## 复现的缺陷

S4（最高）：普通停用后重新启用，owner 新消息被永久吞掉。`retire()` 撤销渠道并把项目会话唯一的 enrollment 标为 `revoked`；重新启用并重载后，新消息先被 `claimClaudeSource` 持久登记，再投给同一个确定性 approval 的 enrollment，`#enroll` 以 `authorization_revoked` 拒绝，`receive()` 返回 `{status:"ignored"}`。无回复、不走普通路径、无反馈，每次激活都如此，claim 列表只增不减。S1/S1b 重载后的新消息同样落入此路径。

S1/S1b：`--version` 与 open 尚在挂起时停用项目，owner 文本得到 `session_conflict`；`cleanup()` 因 `pendingOpen` 返回 orphaned，launch 记为 `orphaned/close_unconfirmed`，工作区预留保留。迟到的子进程在登记前就被注册表杀死，所以没有进程行也没有退出回执；S1 中要到下一次优雅关闭才结算为 `stopped`，S1b 在挂起期间重载则预留跨激活保留，宿主只在 stderr 看到“后台关闭未全部完成”。期间重送为 `ignored`/`duplicate`，新消息无服务。

S2：worker 带 in-flight 轮次被 SIGKILL，测试确认 CLI 写者已退出后同目录重启：launch 仍 `active`，turn 仍 `submitting`，进程行无退出回执，预留保留。重送正确判为 `duplicate`；新消息 `workspace_busy`，无 owner 反馈，worker 全程 `ready`，没有任何启动或准入时的对账。附带现象：被孤儿化的 CLI 的 HOME 目录 `cingcing-claude-owned-*` 无人清理。

S7（发送器换代）：首轮挂在模型上、第二条已排队时，Runtime 换掉连接（`connectNow`，现网 atomic 组合里就是心跳断线后 `recheckTransport` 的自动修复；generation 1→2）。首轮在模型侧正常完成，但回复发送前的 transport check 绑定在被换掉的旧连接上，`deliver()` 抛 `authorization_revoked`：`receive()` 答 `ignored`，outbox 行与 delivery 回执停在 `pending`，重载也不补发。排队的第二条被 `blocked/authorization_revoked`；停止 launch 期间到达的第一条新消息被 `blocked/session_conflict`；再下一条才被服务，但已是新会话（首轮记住的内容丢失，回复 `recalled WORD-none`）。三条 owner 消息静默丢失、无反馈、不走普通路径，重送均判 `duplicate`。对照：路由空闲时换连接没有任何代价（同一会话继续）。S5 已证明 SDK 内部重连不触发此路径，只有 Runtime 层换代才会。

错误选择：一个 binding 不匹配、重复项目或 profile 多字段都让整次激活失败，p 与无关项目 q 均为 0 连接，worker 锁已释放；修正文件后可干净恢复，被拒绝的选择不会打开账本。

已验证正确：非 owner、群聊与跨项目私聊不被 claim；owner 文本绑定到 owner 的会话与应用；发送已提交但回执丢失记为 `uncertain`，重送不再发送。

S5（断线）：路由唯一的落地入口是非原子 `activatePlugin`，其中飞书断线是 SDK 内部重连（同一连接对象、同一 generation，`onReconnecting`/`onReconnected` 之间暂停 ingress，回复走 REST）；Runtime 层的连接换代只在 atomic 模式发生。首轮挂在模型上时触发重连：claim 与回复保留，重连后同源重送判 `duplicate`，第二轮正常服务，只打开一次会话。

S6（带 in-flight 轮次停用）：首轮挂在模型上、第二条已排队时停用项目。首轮记 `uncertain/provider_unavailable`，排队来源在 855a67a 记 `blocked/enrollment_disabled`；两者都无回复、无反馈。停止自行结算：launch `stopped`、CLI 退出有回执、预留与会话释放。停用期间新来源不被 claim，与没有路由的停用项目一样由普通路径答 `ignored`（对照用例）。不重载直接重新启用不会让路由回来：retired binding 先于查重答 `ignored`，新来源由普通路径（owner-pilot 终端）服务直到重载，重载后命中 S4。

## 节点 3 增量（`0db4312`）独立复核

方法：`git archive 0db4312` 导出到临时目录并复制本套件，不碰实现者工作区。实现者入口用例 6/6；本套件 21 个用例同样 14 pass / 7 todo / fail 0：S4、S3、S1/S1b、S2、S7、错误选择与 B1 全部原样存在，节点 3 没有改变任何已复现缺陷。

- `route()` 先查重（进程内 `jobs` 或持久 claim），再把 `turn()` 串到 `binding.chain` 上；持久 `claimClaudeSource` 移到 `turn()` 开头。排队窗口只靠进程内 `jobs`：重启后尚未开跑的排队来源没有 claim，飞书重送会被当作新来源处理（不同于 855a67a 的幻影 claim，但同一条消息在重载前后身份不同）。
- `turn()` 的三处早退（`closed/retired/!authorized`、`check()` 抛错、重复）都在删除 job 的 `try/finally` 之前，会留下陈旧 `jobs` 条目：同一激活内该来源的重送被判 `duplicate`，而账本里没有 claim。停用场景因 binding 已 retired 而无害（`route()` 在查重前即答 `ignored`）。S7 用发送器换代在存活 binding 上触发了这条路径：排队的第二条被 `ignored`、未 claim，但其在换线后的重送被判 `duplicate`，原来源、临时 jobs 与回执三者不一致；目前非原子入口也能经 `connectNow` 到达，不必等节点 5。
- S6 差异：停用时排队中的第二条来源被 `ignored` 且不留 claim；不重载重新启用后它的重送会由普通路径服务。
- S7 差异：换线时排队的第二条同样 `ignored` 且不留 claim，但重送被判 `duplicate`（陈旧 `jobs`）；首轮回复搁浅、停止窗口内的下一条 `session_conflict`、再下一条新会话，与 855a67a 相同。
- “首轮结果未知不再派发第二轮”按入口用例通过：第二条来源已被 claim，既不派发也不走普通路径，owner 无反馈。与计划的门控措辞一致，但仍是静默丢弃，修复时应随 S4 一并给出 owner 反馈。
- 启动与准入时仍无账本对账（S2），enrollment 撤销仍单向（S4）。

## 501db7c 增量（atomic 托管路由）独立复验

方法：`git archive 501db7c` 导出到临时目录并复制本套件，不碰实现者工作区；只用回环模型、飞书替身与临时目录，不部署。

- 实现者用例独立复跑：`test/claude-atomic-host.test.mjs` 4/4、`test/claude-routing-entry.test.mjs` 6/6。两轮各有持久 `sent` 回执，同源重送 ACK 不再开轮次，普通项目 owner 文本到达终端。
- 本套件 21 个用例在 501db7c 上同为 14 pass / 0 fail / 7 todo：S4、S3、S1/S1b、S2、S7、错误选择原样存在；S5、S6 及对照、owner 绑定、回执丢失继续通过。读取方式适配：501db7c 对被 claim 的 ingress 只答 `{status}`，每个结算操作经 observer 同步报出 `{kind:"settled", projectId, messageId, ...}`，harness 把同源同 status 的最新 settled 记录并入结果；飞行中的同源重送另有一条 `duplicate` 的 settled 记录；文件模式没有 observer，S3 改为断言 `status === "received"` 加出站文本。855a67a 的 `scripts/claude-validation/model.mjs` 不 `await reply(body)`，门控模型不成立，套件自带 `gatedModel`，两代用同一份代码。
- 新增 `test/claude-atomic-suspend-review.test.mjs`：真实 `createAtomicPlugin` 加隔离飞书替身，两个 active 项目 p、q，无模型、CLI 或飞书。501db7c 上 3 pass / 0 fail / 1 todo；855a67a 上 1 pass / 3 skipped（`createAtomicPlugin` 不认 `managedClaudeRouting`，`atomic_capability_unavailable`）。

完整发布入口相对同形 test bundle 的缺口：

- 决定性缺口：`scripts/stage-owner-pilot.mjs` 只从审过的 flag 文件读 group 提案（446-453），组装 site 时只有 `...(managedGroupRouting ? { managedGroupRouting } : {})`（499-500），没有任何 `site.managedClaudeRouting` 的生产者；`owner-pilot-entry.mjs:173` 的转发行在真实发布对里永远不触发。真实 `bundleOwnerPair` 产物（临时探测）确认 candidate `main.mjs` 保留对 `managed-claude-routing.mjs` 的运行时导入（4 处、未内联），sidecar 来自普通 `npm run build` 输出复制进 candidate/fallback，与实现者描述的形状一致；差别只在提案从哪来。
- 实现者的 atomic 用例把 `createAtomicPlugin` 从 stdin 重导出成 `main.mjs`，不是 `owner-pilot-entry.mjs`：`__CINGCING_OWNER_SITE__` define、封印与 `need` 校验、`assertOwnerPilotSiteCurrent`（用例里是空桩）、入口转发行都没有被执行。4/4 证明的是组合函数接受提案并能工作，不是发布入口会带来提案。
- 现状因此是两截：普通 build 经非原子 `activatePlugin` 的选择文件能启用路由（S3 的 0666 文件照读），发布 bundle 能转发却无人写入提案；B1 FACT 已改写为钉住这个缺口，B1 desired 要求暂存脚本 `need()` 校验并写入 `managedClaudeRouting`。

新的上线影响边界：不可读提案挂起全部 active 项目。

- `suspendedClaudeRouting`（`src/main.mjs:597-623`）从 `projects` 读项目 id：字符串读作单元素列表；不是数组（缺键、空数组、单个 binding 对象、畸形）就读成 `[]`，加上账本残留 claim 的项目。于是 `claims()` 对每个 active Feishu 项目为真，`receive()` 一律 `{status:"ignored"}`；`status()` 返回 `{status:"suspended", code}`，没有任何读者。注释承诺“单个 binding 对象按单元素列表读取”，代码只读字符串。
- REVIEW-FACT A1：提案缺 `projects`、为空列表、为单个 binding 对象三种形态下，目标项目 p 与从未被点名的无关项目 q 的 owner 私聊都被吞掉：无终端输入、无回复、账本未打开、worker `ready`。
- REVIEW-FACT A2：提案能读出项目 id 时（畸形条目、id 字符串、非 Claude profile）挂起只限该项目，q 的 owner 文本照常到达终端。
- 对照：无提案时两位 owner 的私聊各自到达终端 `["t","tq"]`。
- 期望（todo）：不可读提案不得触及无关项目，且拒绝对宿主可见或在激活前就被拒绝。

能定位单一已授权目标的现成可信源：

- 通道限定为 atomic 站点配置，暂存时经 `define` 编入发布对，不接受运行期文件；非原子选择文件通道不再作为上线途径。
- 来源与 group 提案相同：暂存时从已封印的 `state.json`（停止、原件哈希、入口再核）推导 `projects: [{projectId, ownerId, appId, chatId}]`，校验失败用 `need()` 拒绝整次暂存，而不是挂起。
- `allowed()` 排除 `ownerPilotLedger.projectId`，所以 `pilotProject()` 的试点项目不能做 Claude 目标，目标须是另一个 active Feishu 项目；owner、appId 与 owner 私聊 chatId 由试点两条 owner 决议锚定（`resolvedBy`、`source.chatId`、`state.messages`），沿用 `bindingRevision`。
- 像 `pilotProject()` 一样给提案算 `scopeDigest`（项目 id、appId、ownerId、chatId、bindingRevision），由入口的 site 校验复核。
- `createAtomicPlugin` 对提案做与 group 提案同样的结构校验，失败即抛出：整次激活失败、全部项目 0 连接、修正后干净恢复（错误选择已验证的半径），`projects` 不是非空数组一律拒绝；`status()` 的 suspended 至少要被宿主状态读出。
- 若要超出运维授权的 owner 授权，沿用两条保留决议的模式新增一条 owner 决议。

## 8bbf2c6 独立复验（挂起边界收窄）

方法同上，`git archive 8bbf2c6` 导出到临时目录。本套件 21 用例仍为 14 pass / 0 fail / 7 todo（改动只在 atomic 分支）；实现者 10/10。`test/claude-atomic-suspend-review.test.mjs` 按 8bbf2c6 改写为 9 个用例（`06606d0`）：8bbf2c6 上 6 pass / 0 fail / 3 todo；501db7c 上 3 pass / 3 fail / 3 todo（A1、A2、A2 bounds 在旧代失败即旧缺陷仍在）。

已消除：

- 读不出可信目标（缺 `projects`、空数组、binding 对象、id 字符串、只有 `projectId` 的条目、owner 非身份串）的提案整体拒绝：p、q 两位 owner 的私聊都走普通路径到达各自终端，stderr 打出“无法读取出可信目标（code），该路由整体未装配”，账本未打开，worker `ready`（A1 FACT，六种形态逐一验证）。`claudeNamedProjects` 只把 `projectId/ownerId/appId`（及可选 `chatId`）都符合身份形状的条目算作被点名。
- 点名不存在的项目（`zzz`）不再牵连任何人（A2 bounds）。

仍存在：

- 被点名的可验证目标仍被静默挂起：非 Claude profile、owner 不匹配、可验证条目旁带畸形条目三种形态下，p 的 owner 私聊被吞——无终端输入、无回复、账本未打开，只有一行 stderr“仅挂起提案中归属可验证的项目 p”；`status()` 的 suspended/unauthorized 仍无读者（A2 FACT）。同时点名 p、q 则两者都挂起。期望（todo）：被拒提案不得让任何项目静默，新来源走普通路径或 owner 被告知且宿主可读到挂起状态。
- A3（新钉）：profile 的 `executable` 不存在时提案照样装配、无任何诊断、账本打开；owner 第一条文本被持久 claim 后丢失——`dispatch invalid_options`、无 turn、无回复、无终端输入；launch 记 `orphaned/close_unconfirmed`（`openClaudeSession` 在 `realpath` 处失败，从未 track 子进程，而进程注册表的 `assertStopped()` 在没有子进程时一律判 `close_unconfirmed`），工作区预留保留，`plugin.close()` 以 `owner_cleanup_unconfirmed` 拒绝（宿主看到后台关闭未确认）。期望（todo）：组合或暂存阶段就校验 profile 可打开，不发生 claim。
- A4（新钉，路由单元级，夹具没有 owner pilot）：提案点名 owner-pilot 项目时 `bindings()` 不查 `ownerPilotLedger`，路由照常装配为 `unauthorized`，`claims()` 对该项目为真、`receive()` 一律 `ignored`：pilot 项目的 owner 私聊（含 owner-pilot 命令）会被静默吞掉，`status()` 报 `unauthorized` 但无人读。对照：无 ledger 锚时同一提案 `active`。期望（todo）：组合或暂存阶段拒绝。

pilot 项目排除的核对：

- 确实适用：`allowed()`（`src/managed-claude-routing.mjs:195-209`）无条件排除 `snapshot.ownerPilotLedger.projectId`，每轮 `check()` 与提交后的重算都走它。
- 不变量：`state.ownerPilotLedger` 一旦写入便不可变——`core.mjs:780-781` 要求它与其前值深度相等，不能改也不能删（"Invalid owner pilot ledger association"）。因此不存在“旧试验正式结清后清掉锚”的路径：在这个 state 里 pilot 项目永远不能成为 Claude 目标，与试验是否结清无关。排除的理由在 `runtime.mjs:5567`：pilot 项目的私聊就是 owner-pilot 的命令通道（普通路径对 `ownerPilotCommand` 也拒绝），Claude 路由会 claim 该项目全部 owner 私聊。
- 能否交接给 Cingcing 自己：现行代码下不能，也不应通过改 `allowed()` 绕过所有权。所有权尊重的现成路径只有已有的继任项目机制（`ownerPilotSuccessorProjectId`：owner 明确决定新建的项目，天然不在锚里）；若要让 pilot 项目本身接入，需要一次正式的 owner 决议把 pilot 路由结清并修改锚不变量，属于另一个节点，不是本节点的接线。

实际入口的最小可行路线（给实现者）：

1. 暂存：flag 文件只写 `projectId`；从已封印的 `state.json` 推导 `projects:[{projectId, ownerId, appId, chatId}]`——项目 active/飞书/非 pilot/非群路由/未被封禁，`chatId` 取该项目在 `state.messages` 里 owner 私聊的 `source.chatId`（没有记录就拒绝），工作区为目录；profile 由暂存端给出并当场验证（`realpath` 与 `--version`），endpoint 限回环；任何不满足用 `need()` 拒绝整次暂存。像 `pilotProject()` 一样封 `scopeDigest = sha(JSON.stringify([projectId, appId, ownerId, chatId, bindingRevision]))`。
2. 入口：`assertOwnerPilotSiteCurrent` 用 store 快照重算摘要，不符即抛出（整次激活拒绝，不是挂起）。
3. `composePlugin` atomic 分支：像 group 提案一样先校验形状；`projects` 非非空数组一律拒绝；点名 pilot 项目、群路由项目、被封禁项目或与项目记录不符即抛出；组合时验证 profile 可打开（消除 A3）；保留残留 claim 的拒绝；让宿主快照能读到路由状态，并至少给 owner 一条“路由不可用”的反馈。
4. 非原子选择文件通道从生产入口移除或只留给测试：否则回退到 fallback 时残留的 `claude-routing.json` 会重新组合路由（见 9516905 的 B′ 事实）。

## 9516905 独立复验（配对包与回退 A/B/B′）

结果：实现者 `claude-atomic-host` 5/5（含新加的“同站配对停用”A/B/B′）；`scripts/verify-claude-paired-package.mjs` 在本机安装版 Orca Helper（`ELECTRON_RUN_AS_NODE=1`）下独立复跑通过：candidate 与 rollback 各 26 个文件，两个精确入口都在安装版 loader 里以“Orca host/build changed since staging”拒绝，拒绝前没有打开任何 writer（无 `worker.lock`、无 attempt/writer 文件，状态目录清单与 `conversations.sqlite` 身份不变，无 `managed-claude.sqlite`）。注意脚本要求真实的 `node_modules`：软链接会让 `build.mjs` 的 WS worker 依赖边界检查失败，这是我的导出方式造成的，不是缺陷。

证据边界：

- 只证明了拒绝路径：合成站点没有发布血统与生产封印，在本机必然在 host digest 处被拒；“真实站点被接受并组合路由”这条路径没有被执行，也不能在本节点执行。
- 提案是直接注入合成站点的；`stage-owner-pilot.mjs` 仍没有 `managedClaudeRouting` 生产者，真实发布对依旧不组合路由（B1 缺口不变）。profile 写死 `/opt/homebrew/bin/claude`、endpoint 是 `127.0.0.1:9` 占位，没有任何可打开性验证（A3 在这里同样成立）。
- A/B/B′ 的“普通入口”是源码 `activatePlugin`，不是 fallback 包自己的包装（`owner-pilot-fallback.mjs` 的 loader、备份、handoff、writer 退役检查只以拒绝形态被跑过）。
- B：残留 claim 让重送答 `ignored`，新来源由普通终端服务，Claude 账本原样不动——两库并存但没有结清：被 claim 却从未服务的来源永久被拒，`state.json` 里没有任何记录说明它们被吞过。
- B′（实现者自己记为现状）：普通入口尊重状态目录里残留的 `claude-routing.json`，fallback 包里也带着这段读取代码——回退到 fallback 并不会禁用路由，只要文件还在就会经非原子路径重新组合，且文件 mode/owner 不检查（S3）。

B/C 交付时的核对基线：凭证按项目 id 取（`app:<id>`、`token:<id>`），来自项目记录而非提案；binding 的 `appId` 必须等于项目记录的 `appId`；profile 键不含任何 secret，endpoint 必须回环——当前提案无法指定任意 secret 键，后续改动应保持这一点。

## 原 pilot 项目交接核对（锚不动，9516905 源码）

结论：可以在不改 `ownerPilotLedger` 的前提下改路由规则接入原项目（`core.mjs:780-787` 的深比较校验原样保留），但 `main.mjs:871-873` 的“写者已结清”谓词不是结清证明，而且必须同时满足下列不变量，缺一条就回到 A4。已发实现者（`msg_f83c0601562c`）与协调者（`msg_60a45595ac99`）。

核对到的事实：

- 入口顺序 `runtime.mjs`：群 claim 871 → Claude p2p claim 895（`claimsManagedClaude` → `routing.claims`，75-78）→ 普通路径 922；Claude claim 为真时消息永不进普通路径（896-898）。
- 普通路径对 pilot 项目的现状（`runtime.mjs:5565-5571`）：`/cingcing-pilot` 文本一律拒（5567）；命中任一 pilot activation 的 `sourceKey`/`eventId` 的来源一律拒（5568-5570 → `ownerPilotClaimsSource`，contract 287-296）；其他 owner 私聊文本走普通路径。后继/独立三条指令在 host 包装层 `main.mjs:4688-4691` 被截获，先于 Claude claim。
- A4 根因（代码定位，单测已证）：`allowed()` 197 无条件排除 pilot 项目，但未授权 binding 组合时 `retired=false`、`drained=false`（241 只置 `authorized=false`，236 只在“曾授权→失权”时 retire），所以 `claims()` 401-406 对 pilot 项目返回 true、`route()` 293 返回 `ignored`。
- 871-873 的谓词 = `retiredR8Route(...) || 最后一次 operation 对应的 activation 为 closed/blocked`。`retiredR8Route`（contract 173-187）是 Core 仍 `enabled`、SQLite 已撤销、待 publisher 证明后 `reconcileRetiredR8` 的未结清态。

不变量：

- I1 锚不动：交接记录是新的顶层状态字段（如 `ownerPilotClaudeHandover`），在 `validate()` 中加法校验：形状固定；引用锚的 `projectId/chatId/appId/ownerId/bindingRevision/ledgerFileId` + Claude `binding.approvalId` + `profileId` + 结清证据摘要；写入后只能追加 `withdrawn` 转换，不得删除或改写。
- I2 资格（每次快照重算，不作存储真值）：记录存在且与 binding 全等，并且该项目所有 pilot activation 均 `state==="blocked" && code==="closed"` 且 sources 均 `admitted` 且有 `dispatchId`（`managed-runtime-route.mjs:461` 的 pending/unknown 任一存在即未结清）；不存在 `retiredR8Route` 为真的 enabled 路由；无 in-memory `pilot.active/ending`、无 local fence（`runtime.mjs:5550-5556`）命中该受众；既有 `managedProjectBlocked` 等条件照旧。
- I3 未授权即不认领：组合时 `!authorized` 的 binding 立即 `retire()`（或不进 `byProject`），使 `drained=true`、`claims()` 为假——同时修掉 A4。
- I4 控制指令不入新路径：`claims()` 需拿到 text（75-78 现只传 `chatId`/`messageId`），`ownerPilotCommand(text)` 为真返回 false；`route()` 同样返回 `ignored`。指令回到普通路径被 5567 拒绝，与今天一致。
- I5 旧来源不入新路径：`claims()`/`route()` 对 (a) 任一 pilot activation 的 `ownerPilotClaimsSource(activation, source)` 为真，或 (b) `snapshot.events` 已有 `${projectId}:message:${messageId||eventId}`（`runtime.mjs:1751/2316` 键形）的来源返回 false/`ignored`，由普通路径按现状处理；新来源仅限交接提交之后到达、且由 Claude 持久 claim 首次记录者，不得回填。
- I6 互斥：交接有效期间 pilot 再启动路径（`main.mjs:4688-4691` 的 `receiveSuccessor` 与 inspect/start 处理器）必须拒绝，先显式撤回才能再启动；任何非 closed 的 pilot activation 出现 → I2 使 Claude 失权 → retire。

停用/撤回后果：

- 停用（失权、回退、profile 失效）：retire → 停新入站 → 排空在途会话 → drained；此后该项目 owner 私聊新来源回到今天的普通路径行为。Claude 已 claim 的来源永久不进普通路径（`hasClaudeSource`），未完成 turn 不“结清”，owner 需重发新消息；owner-pilot 库与锚零改动。
- 撤回：显式 owner 决定；前提 Claude binding 已 drained（有在途 turn 时拒绝撤回，避免 A3 的 `close_unconfirmed`）；记录追加 `withdrawn`（不删除）；之后 `allowed()` 重新排除该项目；再交接需新记录并重核 I2。
- 两库：owner-pilot ledger 不追加任何行；Claude 库只含自己的 claim；交接记录不复制 `ledgerFileId` 以外的内容。

最小改动面：`core.mjs` validate（加法）、`managed-claude-routing.mjs`（`allowed`/`claims`/`route`/组合时 retire）、`runtime.mjs` 75-78（传 text）、`main.mjs`（交接决定处理器 + 互斥 + snapshot 字段）、暂存（提案项目 = 锚项目且记录存在）。不是只改一处的小改，但不触锚。

独立复验用例（`test/claude-atomic-suspend-review.test.mjs`，9516905 导出上 11 用例 7/0/4 todo）：新增 H1b FACT——末条 Core activation 仍 `enabled`（`retiredR8Route` 为真，即 871-873 谓词会放行后继试验）时路由保持 `unauthorized`、`receive()` 答 `ignored`；H1 desired（todo）——该形态、仅部分 closed、全部 closed 但无交接记录三种情况 `claims()` 都必须为 false，现在三者都因 A4 返回 true；A4 desired 改为交接感知（无记录则组合时拒绝或组合但不认领）。正向用例（互斥旧 pilot 重启、新私聊只执行一次、旧 source/event 与控制指令两路都不执行、撤回先排空）待实现的记录与受信入口落地后按同一文件补写。

## 326ffb9 独立复验（pilot 交接实现）

改动只在 `src/managed-claude-routing.mjs`（+152/-9）与 `src/runtime.mjs`（1 行）；`core.mjs`、`main.mjs` 未动，锚校验 780-787 原样。结果（临时导出，回环模型 + 真实 CLI 2.1.81）：实现者 `claude-pilot-handoff` 5/5、`claude-atomic-host` 5/5；我的 `claude-atomic-suspend-review` 11 用例 9/0/2 todo、`claude-routing-review` 21 用例 14/0/7 todo 不变；新增 `test/claude-pilot-handoff-review.test.mjs` 5 用例 3/0/2 todo。

已证实（我的快照形态，独立于实现者用例）：

- I2 隔离：末条 Core 仍 `enabled`（`retiredR8Route` 为真）、仅部分 closed、全部 closed 但无记录 → 组合期拒绝，无库文件；针对 closed 形态封存的记录放到 open 形态上被拒（"not formally closed as recorded"）；`claudeHandoffRecord` 对 open 形态拒绝派生。锚摘要不符、无锚项目带记录、多出键、version 非 1 → 拒绝。
- I3：未授权 binding 组合时立即 retire，`claims()` 不再为真（A4 消除：A4 FACT 改写为"组合期拒绝"，A4 desired 通过）。
- I4/I5 正向：正式 closed + 记录 → 新来源只跑一轮（outbound 1 条，receiveId=锚私聊），重送 `duplicate`；`/cingcing-pilot` 指令、activation 记录的 source、Core messages/events 记录的旧来源 `claims()` 为 false 且 `receive()` 答 `ignored`，账本无 claim。
- 反向互斥：快照改为 open 形态（新 activation）→ 路由 retire，新来源 `claims()` 为 false，已 claim 来源保留。
- A3：不可打开的可执行文件改为组合期拒绝（"Claude executable unavailable"，无库、无 claim、`close()` 正常）——但入口随即挂起被提名项目，owner 文本被吞（A3 变成 A2；A1/A3 desired 仍 todo）。

新反例 H2 受众（`test/claude-pilot-handoff-review.test.mjs`，真实 CLI 一轮）：`pilotHandoff` 只按摘要钉住锚，从不比较 `binding.chatId` 与 `anchor.chatId`，`claims()` 也从不看 chatId。(a) 提案省略 chatId → `binding.chatId=null`，同 owner、同 app、非锚私聊 `oc_other` 的来源被 claim 并真实执行一轮（outbound receiveId=`oc_other`）；(b) 提案 chatId=`oc_other` ≠ 锚 → owner 真实私聊 `oc_dm` 的来源被 `claims()` 认领后 `route()` 答 `ignored`：吞掉、不进普通路径、账本无记录。期望（desired，todo）：handoff binding 的 chatId 必须等于 `anchor.chatId`——省略则从锚推导，不等则组合期拒绝。

边界与未做：

- I1 未做 Core 字段：记录由提案携带（`handoff: {version, anchorDigest, activationsDigest}`），路由对每次快照重算两份摘要，所以提案不能伪造结清，只能在一个确实正式 closed 的状态上放行；但没有持久状态、没有受信的写入/撤回入口，撤回 = 改提案 + 重载。已由实现者上提。
- I6 正向互斥未做：交接期间 `main.mjs:4688-4691` 仍可启动 pilot；反向（新 activation → retire）已验证。最小做法可以不动 Core：启动 pilot 前检查已组合路由对锚项目的 `status` 为 active 即拒绝。
- 组合期 retire 对普通未授权 binding 是永久的：本次 worker 生命周期内即使封禁解除也不重新授权，需重载（安全，但须写入说明）。
- fence 是组合期快照：Core 有记录的旧来源都被围住；此前被静默挂起吞掉、任何地方都没记录的来源无法被识别为旧输入（残余边界）。
- 撤回后果（desired，todo）：没有 `withdraw` 入口；"先排空、未知永久保留、再交接需新记录"尚无法驱动。

## 912b94f → 19eef41 独立复验（持久交接、受信决定与可见挂起）

方法：`git archive` 把 912b94f 与 19eef41 分别导出到临时目录（不碰实现者工作区），真实 `createAtomicPlugin` 源码入口、隔离飞书替身与回环模型，全部在临时目录，不部署。19eef41 上实现者套件独立串行复跑：`claude-pilot-handoff` 9/9、`owner-pilot-claude-handover` 3/3、`claude-atomic-suspend` 3/3、`owner-pilot-claude-handover-entry` 3/3、`claude-atomic-host` 5/5、`claude-routing-entry` 6/6、`group-routing-entry` 1/1。本套件：新增 `test/claude-pilot-handover-entry-review.test.mjs`（14 用例，11 pass / 0 fail / 3 todo）；`test/claude-pilot-handoff-review.test.mjs` 按 19eef41 重写（7 用例，6 pass / 0 fail / 1 todo）；`test/claude-atomic-suspend-review.test.mjs` 按 19eef41 重写（9 用例 9/0/0，A2 的期望按设计翻转：从未被路由占用的项目不再挂起，只有占用过的目标被可见挂起）；`test/claude-routing-review.test.mjs` 21 用例仍为 14/0/7 todo。

E4（P0，912b94f 引入，19eef41、59f8603、1d90e4c 均未改；15fcc46 修复，见下文 15fcc46 节）：

- 912b94f 的 D4 让 `feishu-inbound.mjs:434-452` 给每条带 13 位 `create_time` 的飞书消息（即每条真实消息）的规范事件加上 `createdAt`，而普通路径的字段白名单 `inboundFields`（`runtime.mjs:234-251`，只认 `originalCreatedAt`）没有扩：`incoming()`（`runtime.mjs:2294`）对任何未知键一律 `{status:"ignored"}`。
- 已执行（E4 FACT，普通入口、无 pilot、无交接、无路由）：带 13 位 `create_time` 的 owner 私聊被 `ignored`，无终端输入、不入消息表；同一条去掉 `create_time` 即 `received`。影响面是两个入口下每个项目的普通路径，与交接无关。
- 实现者套件看不见它：入口级夹具全是不带时间的替身事件，唯一的 13 位 `create_time` 是 `plugin.test.mjs:1651` 的出站夹具；只有路由级替身（`claude-pilot-handoff.test.mjs:259`）带 `create_time`。因此 D2/D3 的“通过”都建立在真实消息到不了入口的前提上；E4 修复前不能据此宣称入口可用。E4 desired（todo）：真实形状的消息被普通路径 `received`。

912b94f 上复现、19eef41 已消除：

- 旧 pilot 入口（prepare/start）在无交接时抛 `ReferenceError`（A1）；现在无交接可调用（`atomic_managed_unavailable`），有交接一律 `owner_pilot_handed_over`，重载后不变，受信撤回后恢复。
- 拒绝落在写事务内（A3）：现在决定/撤回的拒绝先经 `conflictOf` 在写之外判定，被拒的并发点击不污染写者，插件继续可写（M1、M6：三人并发 `["ok","owner_pilot_handover_in_effect","owner_pilot_handover_not_in_effect"]`，恰好一次撤回，`close()` 结清）。
- 二次决定的错误码、组合即开库、确认超时（C1、M1–M4）均通过。

19eef41 已证实（我的快照与事件形状）：

- D1 持久记录：追加式、≤16 条、每条摘要由 Core 重算，篡改/改写拒绝；记录生效期间 Core 拒绝锚项目的任何新 activation（含空断言对照与超集形态）。
- D3 闭环：受信决定 → 旧入口拒绝 → 受信撤回先排空路由再追加撤回 → 旧入口恢复；撤回提交到 Core 时存活路由自行 retire（H4，无需重载）。
- 受众：handoff 的 chatId 省略则取锚，不等则组合期拒绝（`chat differs from the owner pilot anchor`），appId 同理；同 owner 的其他私聊永不被认领；非 owner、群聊与跨项目私聊不 claim。
- 时间围栏：`before_handover`、`missing_time`、`sealed_source` 各有账本行；边界 `createTime === notBefore` 放行并只跑一轮（H2 positive）。
- D2 可见挂起：只有占用过的目标（残留 claim 或交接生效）被挂起；owner 在锚私聊收到一次“Claude 私聊路由已暂停（code）…”，发送被拒后重发，陌生人围住不发，pilot 指令不被认领；从未占用的项目与 profile 不可打开时，两位 owner 文本都走普通路径。

19eef41 新反例与边界：

- M3（todo）：挂起在组合时算一次（`main.mjs:632-686`），受信撤回后目标仍被围住直到重载；宿主快照只暴露 `ownerPilotClaudeHandover`，读不到 `suspended`（`main.mjs:911-933`）。期望：撤回后不重载即回到普通路径，且宿主可读到挂起。
- E3（todo）：交接已决定但没有任何路由组合（无提案）时，普通路径照常服务锚私聊（两路都到终端），只在原地拒绝 pilot 指令：持久记录本身不是普通路径的排除条件（`managedLegacyBlocked` 不读它）。期望：记录生效期间锚私聊不被静默服务。
- H5（todo，路由级真实一轮）：模型未回复时受信撤回——`withdraw()` 在回复前就返回 true，在途轮次被 `stop()` 封存记 `uncertain`，ingress 早已答 `received`，owner 得不到回复也没有通知，该来源已被 claim 永不回到普通路径。期望：撤回等待在途轮次（以轮次超时为界）或告知 owner。
- 排空未确认窗口（仅代码推断，未执行）：`withdraw()` 抛 "Claude private-chat drain unconfirmed" 时记录仍在生效，而 binding 已 retired、`claims()` 为假，新来源走普通路径直到下一次撤回成功。
- 负载问题：`claude-routing-entry`（unknown first-turn）与 `group-routing-entry`（upgrade）在两个 `node --test` 进程与其他重套件并行时各失败一次，串行两次均 6/6、1/1；没有复现真实竞态，失败形态与机器负载下的时序预算一致，串行可视为全绿，并行不能。

## 59f8603 独立复验（账本物理结清判定与只读提案）

方法同上，导出到临时目录。新增 `test/pilot-settlement-review.test.mjs`（7 用例，5 pass / 0 fail / 2 todo），实现者 `pilot-settlement` 4/4、`claude-handover-proposal` 2/2、`owner-pilot-atomic-predecessor` 3/3。E4 原样（`inboundFields` 未动）。

只读性（现网账本形状：`ConversationStore` 不设 journal_mode，即回滚日志，文件头 18/19 字节为 1/1）：

- R1：`pilotSettlement` 连跑两次、`assertAtomicPilotStopped`、再把目录置为 0555 跑一次——目录清单与目录 mtime、文件 sha256、size、mtime、ctime、ino、birthtime 全部不变，不创建 `-journal/-shm/-wal`。
- R2（todo）：若账本是 WAL 模式（现网不是；只有 `inbound-image-store` 显式 DELETE），只读连接会在账本旁创建 `-wal` 与 `-shm` 并在关闭后留下，账本字节不变，但下一次判定因自己留下的 sidecar 拒绝 `PILOT_LEDGER_UNSETTLED`；只读目录下直接抛 "attempt to write a readonly database"（没有编码拒绝）。`assertAtomicPilotStopped` 同样的打开方式（原有）。建议：打开前先读文件头 18/19 字节，2 即拒绝，或以 `immutable=1` 打开。
- `prepare --managed-claude-proposal` 在 `verifyStartingJournal` 之前对仍在运行的旧插件账本跑 `pilotSettlement`：旧写者正在提交时存在 `-journal`，安全拒绝（重试即可）；`quick_check` 扫描期间持 SHARED 锁，旧写者的提交最多等其 `busy_timeout=5000`（`conversation-store.mjs:53`）。不写。

身份判定（`sha(dev/ino/birthtimeNs)`，路径 lstat，要求普通文件、同 uid、`realpath === path`）：

- 能识别（R3）：另一路径的字节相同副本；同名重建——unlink 后复制回来、或把字节相同副本 rename 覆盖原名；APFS 克隆（`cp -c`）。20 次同名重建得到 20 个不同身份（本机 APFS 不即时复用 inode）。
- 接受：同一文件 rename 走再 rename 回、硬链接（都是同一个文件）。拒绝：符号链接路径（即使指向保留文件，保守）。
- 不能识别（R4，todo）：原地覆盖——`cp x conversations.sqlite` 保留 dev/ino/birthtime，身份通过，判定只剩行级检查：把一个空的 v6 账本复制到原名得到 `PILOT_ENROLLMENT_ACTIVE`（不是 `PILOT_LEDGER_IDENTITY`），把另一份已结清账本复制到原名则被当作保留账本接受。代码注释“substituted or recreated ledger is a lost ledger”只对产生新 inode 的替换成立。残余风险低（需要运维把外来账本复制到现网文件上；同站旧备份会被行检查拒绝，除非它晚于结清）。若要补：在 `facts.settlement` 里保留 pilot 自身行的内容摘要（enrollment/lifecycle/launches/processes/reservations），整文件摘要不能钉（普通路径仍在写这份账本）。
- 代码级备注（未执行）：身份在 open 之前按路径 lstat 取得，读完不再复核（TOCTOU 窗口）；可在读后重算 `pilotLedgerFileId` 不等即拒绝。本机 darwin/APFS 的 `birthtimeNs` 恒有值；Linux 无 statx btime 的文件系统上为 0，身份退化为 dev/ino，ext4 会很快复用 inode 号，同名重建可能通过身份（未执行；发布脚本按 Homebrew 路径写死 macOS）。
- R5：`-journal/-wal/-shm` 不论内容（含空文件）都在开连接之前判 `PILOT_LEDGER_UNSETTLED`，删除后恢复。

重构等价性：`assertAtomicPilotStopped` 与 seal-rollback 改调 `pilotEnrollmentRelease`/`managedExecutorRelease`，执行器谓词是同样四条查询（顺序不同、报错文案相同），`enrolledPilot` 是同一 join 加 LIMIT 1，predecessor 用例 3/3。提案派生（B 点）不写：`claudeHandoverProposal` 纯函数，prepare 只向新 release 目录写 `site.json`（`flag:"wx"`）并带上 `managedClaudeRouting`/`managedClaudeHandover`；Core 的 `state.json` 只读，交接记录只由受信写者在切换步骤追加。

## 1d90e4c 独立复验（切换步骤：只读复验 → 唯一受信写入者追加）

方法同上，导出到临时目录；只改 `scripts/`（提案派生、stage 动作），插件代码未动，19eef41 的结论原样成立，E4 未改。新增 `test/claude-handover-switch-review.test.mjs`（5 用例，4 pass / 0 fail / 1 todo）与入口级 `SW1`（入口套件第 15 个用例，真实 CLI，1/1）；实现者 `claude-handover-switch` 1/1、`claude-handover-proposal` 2/2。

流程序事实（最优先）：

- 切换步骤向运行中候选自己的处理器发请求（`hostQuery(spec, ["plugin","dev","request", spec.candidate, "decide-owner-pilot-claude-handover", …])`），所以切换所在阶段的候选必然在交接存在之前激活。那次激活里提案被组合期拒绝（"not in effect"），锚项目并不挂起——它从未被占用，owner 私聊走普通路径、无通知、无 Claude 账本（SW1、M5）。同一激活里受信决定追加后什么也不组合：owner 下一条文本仍走普通路径；只有记录生效后的新激活才组合路由（SW1 第三次激活、M4）。
- 正式入口每个阶段只激活一次：`owner-pilot-entry.mjs:120-128` 在 `createAtomicPlugin` 之前以 `wx` 写 `candidate-attempt.json`（"Do not turn a lost loader ACK or reload into another live startup"），没有任何发布脚本删除它（S4）。因此“激活（挂起）→ 切换 → 重启候选重组路由”经正式入口不可行：重启切换阶段的候选被拒。
- 最窄可行替代：(a) 流程上两阶段——阶段 N 切换；阶段 N+1 的 prepare 派生出带 `inEffect` 的候选（`assertLiveAtomic` 经 `handover.inEffect` 接受前任面板的 `ownerPilotStartAvailable:false`），其候选激活即组合路由，其切换步骤只做复验（回执 `decided:false`）；代价是再走一次停机/封印，且整个切换阶段锚私聊由普通路径服务、pilot 指令被拒——E3 在这里是该阶段的常态而非边角。(b) 插件改动——受信决定处理器先组合路由再追加（组合失败即冲突拒绝、不写），让切换阶段自己的候选携带路由；它逆转“组合只发生一次”（与 M3 同一机制），须保持排空/撤回语义。

复验顺序（`claudeHandoverSwitchRefusal`）：候选形状 → 本阶段已有回执（任何真值都拒绝，含外来阶段的回执；脚本另查 `switched.stage === stage`）→ 锚摘要 → activation 摘要 → 项目绑定 + 私聊绑定（bindingRevision、项目全部 owner 入站决定消息的 chatId 都等于锚且至少一条）→ 带 `inEffect` 的候选只复验（Core 生效条目 = 候选的 inEffect 与摘要，写者快照报告同一交接）| 生效但候选不带 inEffect → 拒绝 | 结清（settled 且 anchor/activation 摘要与 ledgerFileId 一致）→ 写者快照（可检查、可启动、无交接）。未发现绕过：伪造或外来回执只会导致拒绝；`pilotStartCurrent` 以写者的实时视图为锚，回执与候选只决定拿哪个条目去比对（S3）。边界（S2，todo）：verify-only 分支在结清检查之前返回——带 `inEffect` 的候选即使账本已不再结清（遗留预留）或已不是保留文件也会被放行；prepare 核过，切换不再核。

回执充分性：`claude-handover-switched.json` 只在 `claudeHandoverSwitchReceiptRefusal`（条目摘要与 epoch、磁盘生效条目 = 条目、写者快照报告同一条目）通过后写入；`record-candidate`/`observe-before-rollback` 只在（回执条目 | 候选 inEffect）与写者报告的交接一致时接受不可用的 pilot 启动（S3）。对条件验收足够；`assertLiveAtomic` 从不读回执（只认候选的 inEffect），对下一阶段的 prepare 一致，在回执丢失时同样拒绝。

失败窗口（S1）：写者已追加而回执未写（`decide` 请求与 `jsonFile` 之间崩溃或超时）时，该阶段既不能重切（`owner_pilot_handover_in_effect`）也不能 record（`PILOT_START_UNAVAILABLE`）——安全（不会二次写入）但原地不可恢复：只能重新 prepare（候选带 `inEffect`，切换步骤只复验）或受信撤回后另起证明。建议让 switch 动作把“无回执、Core 生效条目与候选摘要一致、写者报告它”识别为已完成的切换并补写回执。

切换前的站点检查（代码事实，S4 正则，未执行）：`identity(ledgerFile) === spec.sqliteId`（prepare 以来账本未被替换）、Main 写者下恰好一个运行候选 `context-worker.mjs` 的 Context 子进程、`worker.lock` 的 pid 是宿主子进程且带 loader、宿主 pid/runtimeId 一致。

预登记（协调者据 SW1 改派"同一实例受信切换"，即上面的替代 (b)；撰写时实现分支最新仍为 1d90e4c，无新提交）。入口套件新增 `SW2`（第 16 个用例，1d90e4c 上为 todo：提交前断言全部成立，恰在"决定后同一激活内的新来源"处失败——模型 0 次、普通路径入账），新提交落地后去掉 todo 直接跑。判定标准：(1) 提交前无认领——受信决定前锚私聊普通文本走普通路径，无 Claude 账本、无模型请求、无通知，被拒绝的切换不留回执；(2) 提交后互斥——同一激活内决定后锚私聊及时来源恰好一次到模型（`claims=[id]`、`turns=["completed"]`），普通路径不再入账，重投不产生第二轮，旧入口 `owner_pilot_handed_over`，二次决定 `owner_pilot_handover_in_effect` 且不追加，迟到 `before_handover` / 缺时间 `missing_time` / 封存 `sealed_source` 不弱化，另一私聊仍走普通路径；(3) 回执写前中断——同一 spec 重跑不得二次追加或二次组合，若原地补写回执则 `decided` 必须为 false，撤销后重决（decidedAt 不同）不得被认作丢失的那次；否则确切失败点仍是 `spec.managedClaudeHandover`（prepare 时编入，stage-owner-pilot.mjs:841）不可原地重导出；(4) verify-only 物理边界——是否重验结清/身份（S2），以及对账本与 `managed-claude.sqlite` 是否有任何写；(5) 正式包时序——`candidate-attempt.json` 一次性约束下，若仍需重启才组合路由，失败点即 reload 时第二次激活 EEXIST。普通项目持续正常由 E4（无试运行、真实 create_time）与 M2 另一私聊覆盖。

## 15fcc46 独立复验（E4：普通路径收下真实 create_time）

在 4886ef0 上执行（`15fcc46` 之上只多一个测试文件 `test/owner-pilot-pair-bundle.test.mjs`，`git diff --stat` 核过；`src/` 与 15fcc46 相同），导出到临时目录，串行。改动只有 `src/runtime.mjs` 两处：`inboundFields` 加入 `createdAt`；`incoming()` 对携带的 `createdAt` 要求 `Number.isSafeInteger && >= 1`，否则 `ignored`（与 `isCanonicalFeishuInbound` 同一规则，`feishu-inbound.mjs:479-482`）。解析器未动：仍只有 13 位 `create_time` 才带 `createdAt`。

- 原反例（普通入口、无 pilot、无交接、无路由，真实 `FeishuConnection` 的 `im.message.receive_v1` 处理器 + 真实解析器）：带 13 位 `create_time` 的 owner 私聊 `received`，`state.json` 盘上 `messages[].source.createdAt === Number(create_time)`，终端收到 `orca.send`（文本含该消息）；无 `create_time` 的旧格式照旧 `received` 并投递；携带非法时间的规范事件（1.5、0、字符串——真实解析器不会产出，直接交给运行时 ingress）一律 `ignored`，不入消息表、不产生事件行、不投递。E4 FACT 改写为 15fcc46 的已验证行为（原 desired 去掉 todo）。
- 修复前基线对照：未改断言的第一轮在 4886ef0 上 5 用例 1 pass / 3 fail / 1 todo-pass——失败点恰是三处写着 E4 事实的断言：E4 FACT 第 701 行（`{ignored}` → 现在 `received`）、M2 第 1099 行（另一私聊的真实消息 legacy 0 → 1）、M5 第 1364 行（未占用目标上的真实消息 legacy 1 → 2）。按修复后行为改写后 `--test-name-pattern="E4|M2|M4|M5"` 4/4，exit 0。
- 围栏不弱化（M2，交接生效 + 路由已组合）：锚私聊及时来源恰好一轮（`claims=["om_new1"]`、`turns=["completed"]`，模型 1、回帖 1）；重投不产生第二轮；迟到 `before_handover`、无时间与 10 位秒级时间 `missing_time`、封存身份 `sealed_source` 均入 `claude_fenced_sources` 且不到模型/回帖；pilot 指令被普通路径拒绝；另一私聊（无时间与真实 `create_time` 两种）都走普通路径；受信撤回先停 launch（`launches=["stopped"]`）再撤记录，撤回后新来源（含真实 `create_time`）回到普通路径、已 claim 的来源不再成为第二轮。M4（重启后记录仍生效：旧指令拒绝、旧 claim 拒绝、围栏保留、只有真正新的及时来源成轮）照旧通过。
- 受管 pilot 入口：我没有另写用例；实现者新增的 `test/managed-runtime-route.test.mjs`「a registered owner message carrying Feishu's 13-digit create_time…」由我在 4886ef0 上复跑 1/1 exit 0——它证明 `received` → 受管线程 submits 1、子进程 bodyHash、admitted 行 `inputDigest === managedRuntimeSourceDigest(event)`、dispatch 1 / legacy 0 / deliveries 0；不证明飞书外发回复（该夹具无外部回复）。实现者普通入口用例 `test/plugin.test.mjs` 同名 create_time 用例复跑 1/1 exit 0。`test/owner-pilot-pair-bundle.test.mjs` 2/2 exit 0（静态：候选入口 `candidate-attempt.json` 唯一写入点 wx 且先于 `createAtomicPlugin`、无删除；候选内受信决定只追加、路由只在组合期启动）。
- 实现者报告的六文件并行 779/779-1（`legacy Agent request held across fence…` 在夹具取 Owner 时 owner_busy）与该文件单独 87/87：未复跑，与我此前的并行/串行分列结论一致（并行失败为时序预算，串行全绿）。
- 核过的下游消费者（读码，未逐一执行）：`isCanonicalFeishuInbound` 接受合法 `createdAt`；inbox-recovery 对规范来源走 `isCanonicalFeishuInbound`（`inbox-recovery.mjs:142-143`），`legacySource` 只认旧来源形状；迁移预检不严格校验 source 键；`managedRuntimeSourceDigest` 整事件摘要，`createdAt` 计入。WS 路径（`feishu-ws-host.mjs:659/754` 同一校验）我没有 WS 替身，未执行。

## 94d44a9 / 730c8d8 独立复验（同实例受信切换与回退入口开关）

在 730c8d8 上执行（实现分支最新；`94d44a9` 同实例受信切换 + `730c8d8` 回退入口的 `claudeSelectionFile:false`），导出到临时目录，node v25.2.1，`--test-concurrency=1`，回环模型与飞书替身，生产不动。只跑受影响用例：入口套件 `claude-pilot-handover-entry-review` 全文（17 用例，15 pass / 0 fail / 2 todo，exit 0，42.1 s；SW2 去掉 todo，新增 SW3/SW4/SW5 与 E3b desired，M3/SW1 改写或删除）；其余审查套件串行：`claude-handover-switch-review` 5（4/0/1 todo）、`claude-pilot-handoff-review` 7（6/0/1 todo）、`claude-routing-review` 20（14/0/6 todo，B1 改写）、`claude-atomic-suspend-review` 9/9、`pilot-settlement-review` 7（5/0/2 todo），全部 exit 0。实现者改动的五个文件由我复跑（实现者的证据，与我的分列）：`claude-handover-switch` 4/4、`owner-pilot-claude-handover-entry` 3/3、`claude-handover-boundary` 2/2、`owner-pilot-pair-bundle` 2/2、`claude-routing-entry` 7/7，exit 0。

94d44a9 行为事实（我的用例）：

- 决定只从携带封存交接的候选出发：无 `managedClaudeRouting`（或携带的交接不匹配）时 `OWNER_PILOT_HANDOVER_NOT_CARRIED`，在任何边界持有与写入之前（M1：边界未持有、写者完好）；携带时受信决定在同一激活内组合路由（SW2，原 todo 去掉）：决定前无认领（锚私聊普通文本走普通路径、pilot 指令被普通规则拒绝、诊断 "not in effect"、边界空闲）；决定后无重启，锚私聊及时来源恰好一轮（`claims=[om_after]`、`turns=["completed"]`、模型 1、REST 回帖 1），不再走普通路径，重投不产生第二轮，迟到/缺时间/封存照旧入 `claude_fenced_sources`，另一私聊仍普通；同一携带交接的二次决定幂等（同一结果对象、不追加、不持有边界、不重发）。
- 边界（`runtime.holdClaudeTarget`）：决定开始时同步持有、路由挂上后释放；第二持有者 `claude_handover_busy`（SW4：三个决定同时发起恰组合一次、两条 busy、一条记录；持有期间到达的 p2p 来源既不走普通路径也不成轮，释放后经挂上的路由恰好一次；M6：两个撤回与一个交叉决定——恰一个撤回提交，另一撤回 busy）。交叉决定在撤回排空期间答复 `{routing:{status:"composed"}}`（恢复分支在边界之前按 `claudeRoutingStatus.status==="composed"` 返回）：回执可说"已组合"而撤回正在提交，记录才是权威——暂存步骤的 `claudeHandoverSwitchReceiptRefusal` 读 Core 与写者快照，不受此影响；只读 `routing` 的调用方会受。
- 决定后组合失败（SW3，激活与决定之间工作区消失）：记录持久，处理器**解析**为 `{routing:{status:"suspended",code:"managed_claude_unavailable"}}`，路由对象围住被占用项目的全部私聊来源（另一私聊也静默围住；已组合的路由只认领锚私聊），owner 被告知一次（锚私聊），面板 `ownerPilotClaudeRouting {status:"suspended",code,fenced:true}`，无账本；原因未消时同一决定恢复仍解析为同一对象（无第二条记录、无第二次通知）；原因消失后恢复即组合（`{...entry2,routing:{status:"composed"}}`），仍无第二条记录、无通知，下一条及时来源恰成轮一次；每次决定恰一条记录。
- 受信撤回在同一实例释放挂起目标（M3、SW3）：`ownerPilotClaudeRouting → {status:"unavailable"}`，锚私聊下一条来源立即普通、无重载、无第二次通知——原 M3 desired 已成事实。已组合路由撤回后面板仍报 `{status:"composed"}`（排空后的路由对象，M1）：面板分不清排空与在线。
- M3 本轮更正：此前 emit 标签与事件列表错位（第三个 owner 来源实为陌生人的、pilot 指令实为真实形状来源、"撤回后新来源"实为默认合成事件），补回缺失的 `om_c` 后各事实按标签成立：组合期拒绝不写账本行（承载决定的激活已打开空账本，挂起不写行）、通知只到锚私聊且恰一次、陌生人来源静默围住、pilot 指令从不被认领、真实形状来源与无时间来源一样围住。
- SW5（边角：账本路径是目录）：决定在记录持久后**拒绝**（`ERR_SQLITE_ERROR unable to open database file`）——什么都没挂上、无通知、锚私聊静默走普通路径、pilot 指令仍被拒（`ownerPilotStartAvailable:false`）；重试**不拒绝**：恢复分支把激活期的路由对象（携带提案但无决定生效，`occupied={}`）当成决定自己的挂起路由保留，解析 `{routing:{status:"suspended",code:"managed_claude_unavailable"}}` 而面板 `fenced:false`，诊断却写"目标保持围栏直至同一决定恢复装配"；随后受信撤回也在同一账本上**拒绝**——但记录已删除（`ownerPilotStartAvailable:true`、交接消失、路由状态仍 suspended/fenced:false 直到重载）。根因：恢复分支的判定 `claudeRoutingStatus.status==="suspended"` 分不清激活期的挂起路由与决定的挂起路由；撤回处理器先提交再打开残余账本。账本损坏不是常态，但事实是：这里的拒绝不等于"什么都没变"，重试的回执不可信。

730c8d8：回退入口 `owner-pilot-fallback.mjs:91` 显式传 `claudeSelectionFile:false`，`main.mjs:695-699` 据此不读状态目录里残留的 `claude-routing.json`。E3b（新 desired，todo）：带该开关重载后，选择文件仍在、交接仍生效，锚私聊新来源被普通路径 `received`（静默服务），只有回退前已 claim 的来源仍被账本拒绝；实现者 `claude-routing-entry`「the rollback entry's explicit switch disables a selection file…」7/7 之一由我复跑。这是回退的设计形状（回退不组合路由），但 E3 依旧：普通路径的拒绝门不读交接记录——记录生效而路由不在时（回退、或从未组合），锚私聊就是普通路径。E3 desired 在 730c8d8 上仍为 todo。B1 FACT 改写为当前形状：`--managed-claude-proposal` 可选、`claudeHandoverProposal` 只读派生锚的单目标候选（8 个拒绝码）、随交接候选封入站点；无该标志站点不带 Claude 键（855a67a / 501db7c 旧形状保留为分支）。

协调者矩阵（msg_9c5ffff1939e）：(1) 提交前无认领——通过（SW2 第一步）；(2) 提交后互斥——通过（SW2、M1/M2/M4 不变）；(3) 回执写前中断的幂等对账——处理器级通过（同一携带交接幂等、并发恰一条记录：SW2/M6/SW4），暂存级 S1（补写回执）仍为 todo（脚本未改，回执丢失仍 `owner_pilot_handover_in_effect` 原地不可恢复）；(4) verify-only 物理边界——S2 desired 仍为 todo（verify-only 分支在结清检查之前返回）；切换步骤对账本与 `managed-claude.sqlite` 无写（读码：`hostQuery` + `readFileSync` + 回执 `jsonFile` 到 stage 目录）；(5) 目标保护——通过（SW3 挂起围栏 + 通知 + 同实例撤回释放；M3），边角 SW5 待取舍；(6) 普通项目持续正常——通过（E4/M5/E1 在 730c8d8 上不变）。撰写时 S1、S2 与发布说明前提仍未见提交：94d44a9 之后"阶段 N 的候选不携带路由"这一前提已不成立（切换阶段自己的候选即组合），但正式入口每阶段一次激活（`candidate-attempt.json`）不变。

## 58700ed 独立复验（被持有来源不回到已终止/已替换的传输）

实现者在 b46eb9b（WS 级证据，src 未动）上复现断线缺陷后提交窄修订 `58700ed`（未推送）。在 58700ed 导出树上执行，node v25.2.1，`--test-concurrency=1`，真实 CLI 2.1.81 + 回环模型 + 隔离飞书替身（每连接一个 Worker，真实入站描述符与回调确认路径），生产不动。只跑受影响用例：实现者两套（实现者的证据，由我复跑）`claude-handover-window` 5/5（19.3 s，0 跳过）与 `claude-pilot-handoff` 10/10（10.2 s）；基线 b46eb9b 上 `claude-handover-window` 4/4（17.9 s），其中「reproduces the defect」的旧断言（requests 1、turn completed、receipt uncertain、重投 ×2 duplicate）在修订前通过、修订后翻转通过——红绿成对独立确认。我的审查套件串行：入口 `claude-pilot-handover-entry-review` 17（15/0/2 todo，57.3 s）、`claude-handover-switch-review` 5（4/0/1 todo）、`claude-atomic-suspend-review` 9/9、`claude-routing-review` 20（14/0/6 todo）、`claude-pilot-handoff-review` 7（6/0/1 todo）、`pilot-settlement-review` 7（5/0/2 todo），全部 exit 0（routing 首轮 S2 FACT 失败是导出树缺我分支的 `test/fixtures/claude-crash-worker.mjs`，补入后通过，非回归）。

58700ed 事实（读码 + 运行）：

- 释放路径（`runtime.mjs` 入口：`claudeTargetReady` 之后）：`current() && !terminated()` 时照旧经 `descriptor.onMessage` 恢复（SW4/M6 不变）；否则副本永不回到该传输——挂上的路由认领该来源且有 `unserved` 时，经 `fenceClaudeSource` 记入 `claude_fenced_sources`（reason `transport_terminated`；binding 本会封存的来源保留其封存原因），返回 `{status:"ignored"}`，**不是 claim**（`claude_dm_sources` 为空），恢复连接上的重投恰一次被服务、再重投 duplicate；无路由可记录（挂起路由无 `unserved`、来源不被认领、或路由抛错）时显式拒绝 `claude_handover_source_unconfirmed`，不回 "received"、无记录。
- `terminated()` 取周期检查自己的判定（`state:"blocked"` 且 `faultCode:"sdk_failed"`）。残留：已死但尚未被标记的传输不在判定内，副本照旧恢复到它上面（启回合、发送失败、既有 uncertain 行）——这是实现者声明的 (c) 划界；uncertain 行机制本轮未复验。
- 被持有项目的普通（非 Claude）p2p 来源在已终止/已替换传输上同样改为显式拒绝（此前会恢复到死传输上跑回合）：方向更安全，但对非受管来源也是行为变化，且该情形无记录（证据限制）。
- `status()` 新增 `unserved`（`transport_terminated` 且此后无 claim 的行数）；快照 `ownerPilotClaudeRouting` 仅在 >0 时带 `unserved` 键，既有 deepEqual 形状不变（我的 SW 用例全部照旧）。`status(undefined)` 先经 `byProject.get` 守卫返回 unavailable，快照不会抛。`fenced` 计数从此包含已服务的 unserved 痕迹（服务后行保留），不再只是"被挡下的来源"——发布说明需标注。
- C1（决定先完成）：`decided.routing` composed；旧副本 ignored、requests 0、receipts []、sends 0、claims []、turns []、`fenced=[["om_d1","transport_terminated"]]`、`unserved=["om_d1"]`、快照 `{projectId:"p",status:"composed",unserved:1}`；恢复后重投 received（requests 1、sends 1、receipt sent om_out1）、再重投 duplicate，`unserved` 归 []，快照回到 `{projectId:"p",status:"composed"}`。C2（先替换）：`before.fenced` 为该行、旧副本 ignored（不再以 `atomic_cleanup_unconfirmed` 收口），其余不变。C3（协调者的"无路由可确认"）：决定前移除 profile 可执行文件 → 决定解析 suspended（`managed_claude_unavailable`）、快照 fenced:true；旧副本 `claude_handover_source_unconfirmed`，0 请求 0 发送、无 claim、无记录；恢复后两次重投 ignored、恰一条通知、未服务。C3 是账本可打开的挂起形状（同 SW3），不替代 SW5 边角——SW5 定向修订另行提交。
- 服务级（`claude-pilot-handoff` 新增）：路由不能担保的来源（他人、他聊、他项目、非规范形状、pilot 指令）返回 null 且不记录；封存来源保留封存原因且不计入 unserved；及时来源记 `transport_terminated`、`unserved` 1、不是 claim；健康传输上的副本恰一次被服务后 `unserved` 0、`fenced` 不变；再副本（记录或接收）都是 duplicate。
- 替身的重投是测试手动放行的帧，不证明飞书会重投（用例自注）；发现的 5（挂起路由按项目围栏）收窄与 SW5 仍待后续提交。

## 3a4777a 独立复验（SW5：账本打不开仍以记录围栏；E3b：回退入口的记录在效围栏）

实现者按序完成 SW5/E3b 门槛（定向复现 → 窄修订 → 提交 `3a4777a`，基于 58700ed，未推送、未部署；仅 `src/main.mjs` 三处 + 三个测试文件），派发 `task_b9360814758f`（msg_f77ec749a9f3）要求只跑受影响用例、串行。在 3a4777a 导出树上执行，node v25.2.1，`--test-concurrency=1`，真实 CLI 2.1.81 + 回环模型 + 隔离飞书替身，生产不动。实现者派发的三套（实现者的证据，由我复跑）`node --test --test-concurrency=1 test/claude-handover-window.test.mjs test/claude-routing-entry.test.mjs test/owner-pilot-pair-bundle.test.mjs` 17/17 exit 0（含 SW5 两种形状、E3b 与 bundle guard）。我的六套串行：入口 `claude-pilot-handover-entry-review` 17（17/0/0 todo，49.1 s）——E3 FACT 改写，E3 desired 与 E3b desired 消除为 FACT，SW5 改写为目录 / 非账本文件两种形状；`claude-routing-review` 20（14/0/6 todo）、`claude-atomic-suspend-review` 9/9、`claude-handover-switch-review` 5（4/0/1 todo）、`claude-pilot-handoff-review` 7（6/0/1 todo）、`pilot-settlement-review` 7（5/0/2 todo），全部 exit 0，与 58700ed 一致。红绿成对：同一组 E3 / E3b / SW5×2 在 58700ed 导出树上 4/4 失败——E3 锚来源被普通路径 `received`；E3b 等不到通知（锚私聊静默普通）；SW5 目录形状 `ERR_SQLITE_ERROR` errcode 14 `unable to open database file`、非账本文件 errcode 26 `file is not a database`，都自 `suspendedClaudeRouting` 的残余开库抛出、决定拒绝——在 3a4777a 上 4/4 通过。实现者的 60 例回归与 `npm run check` 是实现者的证据，本轮未复跑。

3a4777a 事实（读码 + 运行）：

- `suspendedClaudeRouting`：残余开库整体 try/catch → 失败为 null、只记一行诊断（`Claude 私聊账本无法打开，挂起的路由只以交接记录围栏；…`），不再使组合失败；`occupied` 从组合时一次算死的集合改为函数，每次 `claims`/`receive`/`status` 按持久事实求值（`residual.retained(projectId)`（try/catch）|| `ownerPilotHandoverInEffect(store.snapshot(), projectId)`）——决定在路由建立之后生效或结束，围栏随之起落。容忍按行为（打不开/读不出），不按错误码白名单；对外 code 是实际错误码 `ERR_SQLITE_ERROR`。
- SW5（处理器级，目录 / 非账本文件两种形状，决定持有期间植入）：决定**解析** `{status:"suspended",code:"ERR_SQLITE_ERROR"}`，记录持久（handovers 1，回执 entry 与记录 deepEqual），hold 已释放；诊断两行依序："交接决定后未装配（ERR_SQLITE_ERROR），目标保持围栏…" 与 "账本无法打开…"。锚私聊来源 ignored、applied 0、requests 0、owner 通知恰一条（`已暂停（ERR_SQLITE_ERROR）`，receive_id 锚 chat），不走普通路径；pilot 指令仍被拒；面板 `{projectId:"p",status:"suspended",code:"ERR_SQLITE_ERROR",fenced:true}`、`ownerPilotStartAvailable:false`；恢复的决定回执与首次 deepEqual（同一路由对象）、记录仍 1、下一条来源围栏且无第二条通知；账本路径原样（目录仍是目录、文件内容不变），`h.ledger()` 读为空；受信撤回**解析**（`withdrawnAt >= decidedAt`，诊断 "账本无法打开，撤回后旧 claim 无法拒绝普通路径"），二次撤回 `owner_pilot_handover_not_in_effect`，面板 `{projectId:"p",status:"unavailable"}`、交接消失、`ownerPilotStartAvailable:true`，下一条来源走普通路径恰一次、无新通知。预登记四条（记录与围栏一致、跨重试恰一条通知、重试不回执"挂起而不围栏"、撤回不删记录后拒绝）全部成立；WS 级 C1/C2/C3、SW2/SW3/SW4/M1/M3/M6 不变。
- E3（普通入口、无选择文件、记录生效）：此前锚私聊被普通路径静默服务；现在普通入口在 `selection` 为 null 且 `ownerPilotLedger.projectId` 的记录在效时挂 `suspendedClaudeRouting([anchorProject],"claude_handover_without_route",openManagedClaudeClaims)`——锚来源 ignored + 一条通知（`已暂停（claude_handover_without_route）`，锚 chat），另一私聊静默围栏（挂起路由按项目围栏，M3 语义），pilot 指令 ignored，无终端输入、无模型请求、不创建账本，记录不变；面板 `ownerPilotClaudeRouting {projectId:"p",status:"suspended",code:"claude_handover_without_route",fenced:true}`，普通入口的面板只在 suspended 且 pilot 账本存在时多出这一键（`ownerPilotClaudeHandover`/`ownerPilotStartAvailable` 仍不暴露）。选择表达式与 atomic 路径未动（bundle guard 165–168 仍钉住；无 pilot 的普通项目 E4 不变）。
- E3b（回退入口 `claudeSelectionFile:false`，选择文件仍在、记录生效）：同样由记录围栏——旧 claim 仍被拒绝（账本 claims 不变、不结清），新来源 ignored + 恰一条通知，再来的来源与 pilot 指令 ignored、无第二条通知，无模型请求，记录 1 条未撤回，面板 fenced:true。一个顺序事实：通知由占用项目的**第一条**被围栏投递带出——旧 claim 重投先到时就是它带出通知（实现者用例先发旧 claim、却只在新来源之后断言总数，未钉住是谁触发；94d44a9 起挂起路由对残余 claim 的 receive 即如此，不是回归；通知内容属实，无害）。
- 撤回处理器：残余开库 try/catch → null（诊断 "撤回后旧 claim 无法拒绝普通路径"），状态仍置 unavailable、仍解析；记录先撤回再开库，不再有"删记录后拒绝"；`attachClaudeRouting(null)` 被运行时容忍（WeakMap 删除），被持有来源经普通路径恢复。bundle guard 钉住新形状（catch 只记日志、不 throw；candidate/fallback 两个发布入口都带普通路径的记录围栏与 try/catch 残余），对修前源红、修后绿（实现者证据）。
- 读码备注（非门槛）：`claims()` 里 `residual.claims(...)` 未包 try/catch，而 `retained()` 包了——同一残余对象一处容忍一处不容忍；残余已成功打开后再读失败属罕见（I/O 错误），影响是该来源的入口回调抛错；非回归（94d44a9 起即未包）。
- 权衡（实现者写入发布说明，核对属实）：(a) 账本不可读期间，旧 claim 无法被普通路径拒绝、挂起围栏不落记录（只有通知 + 快照）；(b) E3b 围栏按项目（与组合挂起路由同语义），收窄到锚私聊是单独变更（与发现 5 同类，锚 chatId 来自密封提案，不需持久化到决定记录）；(c) 非 atomic 面板仅在 suspended 时多出 `ownerPilotClaudeRouting` 键；(d) 58700ed 的三点（`terminated()` 检测延迟窗口；死/替换连接上的非 Claude p2p 来源显式拒绝且不落记录；`status().fenced` 含已服务的 `transport_terminated` 痕迹、`unserved` 为欠数）。
- 730c8d8 的回退形状仍是独立待决（实现者未接受为已验收）。

## d2ecae2 独立复验（账本身份凭证 + 以排空证据门控撤回；DeepSeek 证据在先）

协调者派发 `task_c54728640da8`：审 d2ecae2（基于 3a4777a，DeepSeek 产出的撤回保护版本），串行复跑路由、pilot-handoff、atomic 与 WS 受影响用例，先报 DeepSeek 证据及最小反例，Claude 对照 SHA 到达再比较，暂不合并。谱系先说明：d2ecae2 不在实现者分支的谱系里——`shuli/claude-feishu-product` 自 3a4777a 另走 f54ebf6 → 6ca25e4 → b1eba8f → f236424 → e8fcca4 → a0b5477 → 86f615a（7 个提交，不含 d2ecae2），两版互不包含，比较的是两种设计而不是同一修订的前后（比较见下节）。改动面：`src/conversation-store.mjs`（+163）、`src/main.mjs`（196 行改动）、`src/managed-claude-routing.mjs`（65 行改动）与 7 个测试文件（新增 `claude-handover-recovery` 8 例），共 10 文件 +737/−126。在 `git archive` 导出树上执行，node v25.2.1，`--test-concurrency=1`，回环模型 + 隔离飞书替身（WS 级用真实 CLI 2.1.81），生产不动，无真实消息。

DeepSeek 证据（DeepSeek 自报，未经我复跑的部分不引用）：纯逻辑/账本 28/28、打包 6/6；入口级因 127.0.0.1 listen EPERM 未验证。我串行复跑同一提交的 17 套（DeepSeek 的证据，由我复跑）：14 套 exit 0——`claude-handover-recovery` 8/8、`claude-handover-switch` 4/4、`claude-handover-boundary` 2/2、`claude-handover-proposal` 2/2、`owner-pilot-claude-handover` 3/3、`pilot-settlement` 4/4、`owner-pilot-atomic-predecessor` 3/3、`owner-pilot-pair-bundle` 2/2、`owner-pilot-v6-fallback` 2/2、`claude-managed` 9/9、`claude-atomic-host` 5/5、`claude-atomic-suspend` 3/3、`claude-pilot-handoff` 10/10、`plugin` 155/155；3 套入口级 exit 1，失败的都是 d2ecae2 自己改写、却与其自身行为不符的期望（DeepSeek 没跑过入口级，期望是照设计写的）：`claude-routing-entry` 7/1（E3b 第 725 行 `privateInputs.length` 实际 1、期望 0——第 720 行刚断言另一私聊的普通输入使它为 1，计数器累计，同一用例自相矛盾）；`owner-pilot-claude-handover-entry` 1/2（第 221 行面板 code 实际 `managed_claude_unavailable`、期望 `claude_handover_drain_unconfirmed`——组合停在缺席的可执行文件，回执与面板一致地报组合错误码，测试却期望账本码；第 332 行交叉 `[withdraw, decide(恢复)]` 实际 `["ok","ok"]`、期望 `["ok","claude_handover_busy"]`——组合路由下的恢复决定在持有边界之前返回）；`claude-handover-window` 5/2（SW5×2 第 1137 行 code 实际 `claude_handover_drain_unconfirmed`、期望 `ERR_SQLITE_ERROR`；WS 级「the withdrawal's wait window」与其余三例通过）。

d2ecae2 事实（读码 + 运行）：

- 身份凭证（`conversation-store.mjs`）：`fileIdentity(stat)` = dev/ino/birthtimeNs 的 sha256（30）；`inspectManagedClaudeLedger(file)`（42–）只读，以下任一即 null：`-journal/-wal/-shm` 旁车存在、`quick_check`≠ok、`claude_ledger_identity` 表缺失、行≠(1,fileId)、读前读后身份变化。表由构造器在 `claudeRouting` 选项下 `CREATE TABLE IF NOT EXISTS` 建立（177），构造器每次打开都 `BEGIN IMMEDIATE … COMMIT`（117）——任何打开都改写文件字节。`certifyClaudeLedgerIdentity()`（233）= `INSERT … ON CONFLICT DO NOTHING` 后回读。`claudeDrainState(projectId)`（248）计 activeSessions、未结清轮次（`status NOT IN ('completed','failed','interrupted')`——**`uncertain` 算未结清**）、activeLaunches、未退出进程、预留、pendingOutbox。
- 路由（`managed-claude-routing.mjs`）：`requireManagedClaudeLedger`（42–49）——`createLedger===true && !existsSync` → `{fileId:null,create:true}`，否则 inspect 必须通过，不通过抛 `claude_handover_drain_unconfirmed`。`startManagedClaudeRouting`（236–300）：交接绑定只认 `options.createLedger === true` 的首次建库；非交接组合对自己打开的任何文件惰性盖章（274–275：`claudeLedgerIdentity() ?? certifyClaudeLedgerIdentity()`）。`withdraw`（681–698）：先 `retire(binding)`（不可逆：enrollment 撤销），再查 unconfirmed、身份≠ledgerFileId、排空状态——任一不满足抛 `claude_handover_drain_unconfirmed`。`openManagedClaudeClaims`（727–756）：文件不存在 → null；否则**完整构造器打开**（缺表即建表、每次打开改字节、从不盖章）。
- `main.mjs`：普通入口的选择组合包进 try/catch（784–815）——一个非法选择不再使整次激活失败，路由对整个选择丢弃，被点名项目的私聊走普通路径，不建库；JSON 非法仍拒绝激活。决定传 `createLedger: !resuming`（1172）：只有首次决定能建库；可执行文件缺席时组合在建库之前就停下（探测：决定后状态目录只有 `state.json`，无库）。撤回处理器（1297–1347）：挂起路由没有 `withdraw` → 一律 `claude_handover_drain_unconfirmed`；组合路由上被拒的撤回把路由换成仅锚的挂起路由；只有恢复的决定会重组——而 `retire` 已撤销 enrollment，重组的路由对新来源 claim 后忽略（E6，S4 形状）。`suspendedClaudeDisposition`（133–147）：`retained` 按**该条消息**是否已知 claim——识别出的重投旧 claim 被围栏且无通知，第一条未识别的锚来源带出通知；锚收窄（发现 5）在本版落地。
- Core 交接记录不带账本身份：只有 `activationsDigest, anchorDigest, decidedAt, notBefore`。

新套件 `test/claude-handover-identity-review.test.mjs`（纯逻辑 LI-P1…P8 + 入口 LI-E1…E7，15 例 15/15，19.0 s；须 `--test-isolation=none --test-reporter=tap`，默认进程隔离下顶层 await 之后的入口用例不注册、只报 8 例）：

- 纯逻辑：P1 只有 `createLedger:true` 建库；P2 首次建库失败（路径是目录）不留任何东西；P3 曾运行后删除 → 拒绝、不建库、残余 null；P4 自身副本替换 → 拒绝且副本不动，原文件改名回位 → 接受；P5 **反例**——副本 `DELETE FROM claude_ledger_identity` 后重新盖章即被接受，空的白板盖章库也被接受并判定已排空；P6 无凭证的旧库对交接只读拒绝，但任一非交接组合（项目 q）给它盖了章，此后交接信任它；P7 合法排空：空 → true，有 active 行 → 拒绝且 binding 已 retired，结清 → 重组 → true；P8 `-journal` 旁车 → 未确认，旁车消失才恢复。
- 入口：E1 首次建库失败 → 修复路径 → 恢复的决定不建库、撤回被拒、记录不动、跨重启（**锁死**）；E2 曾运行 → 删除 → 重启挂起（drain_unconfirmed，围栏），重投 claim 被围栏 + 一条通知，新锚来源被围栏无第二条通知，`oc_other` 普通，pilot 指令被拒，恢复决定与撤回都拒，无库；E3 副本 → 拒绝，重投 claim 被围栏无通知、下一条锚来源带通知，撤回被拒，凭证行 1、inspect null，原文件回位 → 组合、撤回解析、旧 claim 从不普通；E4 **反例**：重新盖章的副本 → 重启组合、撤回解析；E5 无凭证旧库：激活挂起不围栏（`managed_claude_unavailable`，尚无记录），残余读者迁移 schema（建空身份表、文件字节变），决定在账本处被拒（记录已持久、无凭证行），撤回被拒；E6 组合路由上的被拒撤回 → 挂起 + 一条通知，恢复决定重组但 enrollment 已撤销 → 新来源被 claim 并忽略（无回合，lifecycle 有 `revoked`），二次撤回被拒 → 再次挂起，结清后排空状态全 0 → 恢复决定重组 → 撤回解析；E7 合法排空：同实例撤回解析、StartAvailable true、routing composed、旧 claim 被拒、另一私聊普通、无通知。

我的其余套件串行：入口 `claude-pilot-handover-entry-review` 17（9/8，33.5 s）——八处是到 d2ecae2 的行为翻转（对照后已按设计条件改钉，见「两版比较」）：E1 第 568 行 `h.ledger()` 为 null（普通入口的选择 + 交接绑定 + 无库：d2ecae2 不再由普通入口建库，路由被丢弃）、E2 第 654 行 "Missing expected rejection: no proof"（try/catch 吞掉）、E3 第 815 行 'received' vs 'ignored' 与 E3b 第 855 行 'ignored' vs 'received'（锚收窄后另一私聊普通）、M3（撤回 `claude_handover_drain_unconfirmed`）、SW3 第 1784 行 1≠0、SW5×2 第 1969 行 code；`claude-routing-review` 20（14/0/6 todo，51.5 s；回退入口 FACT 改钉为上述 try/catch 行为）；`claude-pilot-handoff-review` 7（6/0/1 todo，7.7 s；harness 改传 `createLedger: !existsSync(file)`，H5 FACT 翻转见下）；`claude-atomic-suspend-review` 9/9（9.1 s）、`claude-handover-switch-review` 5（4/0/1 todo）、`pilot-settlement-review` 7（5/0/2 todo），与 3a4777a 一致。

最小反例（协调者点名的情形）：

- **A 锁死，无产品内出口**：首次建库失败后修复（E1）、曾运行后删除（E2）、替换（E3）、旧库无凭证（E5）、在途轮次遇撤回（L）——挂起路由没有 `withdraw`，决定不重组，记录不动，围栏保留，只有重载同一个挂起状态。"记录在而库不在"本可以是"什么都没跑"的证明（首次决定建库先于任何认领），但 Core 记录不存 fileId，无从区分"从未建成"与"建成后被删"。修法：首次建库成功时把 fileId 写进 Core 记录；记录有 fileId 而库不在/身份不符 = 证明被破坏，拒绝；记录无 fileId 且无库 = 证明什么都没跑，允许撤回。
- **B 凭证自指**：凭证只是库对自己的声明——连同凭证一起替换的库（P5、E4）、空的白板盖章库都通过并"已排空"；Core 不持身份，替换整体不可见。修法：身份放在账本之外（Core 记录或 sealed 提案），或与 Core 持有的值比对。
- **C 惰性盖章绕过旧库规则**：无凭证旧库对交接拒绝，但任何非交接组合给它盖章后交接即信任（P6）——非交接组合不应写凭证。
- **D 被拒撤回退役路由**：`retire` 先于校验——组合路由上一次被拒的撤回让锚私聊挂起直到恢复的决定，而重组用的是已撤销的 enrollment，新来源被 claim 后忽略（E6；S4 形状）。校验应先于 `retire`。
- **E 残余读者写库**：旧库被拒（E5），但挂起路由的残余打开是完整构造器——迁移 schema、每次打开改字节，却不盖章。读残余应只读、不写 schema。
- **F 普通入口行为变化**：非法选择不再使激活失败，而是整个选择被丢弃、被点名项目私聊走普通路径（routing-review FACT）；回退到本版前的行为是"整次激活失败"，发布说明需标注。
- **G 恢复决定的早返回**：组合路由下的恢复决定在边界前返回，交叉撤回遇不到持有者（实现者用例第 332 行）——与实现者自己的 WS 级窗口用例（撤回持有边界）口径不一，需定取舍。
- **H 旁车**：`-journal` 旁车在场即未确认（P8），崩溃后残留的旁车没有恢复路径说明。
- **L H5 翻转**：在途轮次遇撤回——停止把轮次记为 `uncertain`，`uncertain` 算未结清，此后每次撤回都拒绝，跨重组；owner 的回复静默丢失（`claude-pilot-handoff-review` H5 FACT 改钉）。要么撤回等待在途轮次，要么结清/识别 `uncertain`。

成立的部分：**I** 锚收窄——另一私聊普通、旧 claim 被围栏、通知只由第一条未识别的锚来源带出（E2、E3）；**K** 拒绝不改 Core 决定、不隐式建库——E1–E6 记录与快照一致，该建不成的库不存在；原项目之外不被拦（`oc_other`、项目 q、plugin 155 例）。

最窄可采纳范围（d2ecae2 作为设计）：锚收窄（I）、拒绝不改记录（K）、首次建库由首次决定独占（P1/P2）可取；凭证（B/C）、锁死（A）、撤回顺序（D/L）与残余写库（E）修好之前不可合并。

## 两版比较：d2ecae2（凭证在库内）对照 86f615a/6f68d71（打开时核身份）

协调者 `msg_6bd18bf84a55`：对照 SHA 86f615a 到达后用同一隔离矩阵比较两版——真实原库服务一轮并停机 → 换成另一份通过 schema/完整性检查的有效 SQLite（另测字节相同副本）→ 重启后尝试撤回；对照原库回位正常撤回、首次无库、旧库无证据、原项目之外不应被拦；只校验本进程打开时看到的 inode 不能证明停机前账本；写出各版独立反例、最窄可采纳范围、实际通过/未跑项。未经共同验证不合并，不动生产。

谱系：对照版本是实现者分支的 86f615a（挂起路由的撤回只从可读的原库确认排空，缺席也拒绝；组合路由的撤回在排空前后各核一次物理身份）与其后的 6f68d71（挂起路由只围锚私聊——M3 收窄）。两者都基于 3a4777a，不包含 d2ecae2；d2ecae2 也不包含它们——比较的是两种设计，不是同一修订的前后。方法：同一组审查文件复制到两棵 `git archive` 导出树（d2ecae2、6f68d71），套件按设计条件钉——`CERT`（`ConversationStore.prototype.certifyClaudeLedgerIdentity` 存在即 d2ecae2）、`ANCHOR_ONLY`（`main.mjs` 含 `chatId === anchorChat(projectId)` 即 6f68d71）——每条 FACT 对两版各断言各自已验证的行为，上节"对照 SHA 前不改钉"的八处翻转（E1/E2/E3/E3b/M3/SW3/SW5×2）与 H5 翻转都已改钉；node v25.2.1，`--test-concurrency=1 --test-isolation=none --test-reporter=tap`，回环模型 + 隔离飞书替身，WS 级用真实 CLI 2.1.81，临时导出树，生产不动、无真实消息。新增套件 `test/claude-ledger-identity-matrix-review.test.mjs`（MX1–MX8，9 例）用同一文件跑两版。

两版机制（读码）：

- 86f615a/6f68d71：身份只在打开时核（`assertLedgerFile()` 比对打开时看到的 stat/inode），库内无凭证，Core 记录无身份（`activationsDigest, anchorDigest, decidedAt, notBefore`，与 d2ecae2 相同）。挂起路由 `withdraw()`：无残余 → unconfirmed；`residual.assertLedgerFile()`；`residual.notStopped(projectId)`。组合路由的撤回 = `assertLedgerFile(); retire; await drain; assertLedgerFile(); 有 unconfirmed 即抛`——**没有** launch/turn/outbox 审计。处理器 catch 只释放边界并重抛，不记日志（被拒的撤回在 stderr 上不留一行，SW5 FACT）。非法选择使整次激活失败（无连接、无库、锁释放；3a4777a 以前的行为，不是回归）。6f68d71：挂起路由 `claims()` = 残余 claim ‖（`occupied(projectId) && chatId === anchorChat(projectId)` 且不是 pilot 指令），`anchorChat` 读 Core 的 `ownerPilotLedger`——没有锚即 undefined，什么都不围、不通知，面板也没有 `ownerPilotClaudeRouting`（该键只在 `ownerPilotConfigured && managedClaudeRouting && ownerPilotLedger` 时出现）。
- d2ecae2：见上节。本次补确认：**普通入口对交接永远组合不出路由**——它不传 `createLedger`，`requireManagedClaudeLedger` 对不存在的库抛 unconfirmed，所以在新的状态目录上普通入口（选择 + 交接绑定）一律挂起 `claude_handover_drain_unconfirmed`、围锚私聊、一条通知、永不回合（E1 CERT 分支）；只有受管入口的首次决定建过库之后，普通入口才能续用。

协调者点名的矩阵（9 例，两树各 9/9；每例先经 WS 级真实 CLI 服务一轮或由首次决定建库，再停机替换/删除）：

| 情形 | d2ecae2 | 86f615a/6f68d71 |
|---|---|---|
| MX1 原库 → 另一份通过 schema/完整性检查的有效 SQLite → 重启撤回 | 挂起 drain_unconfirmed；撤回拒绝；记录保留；StartAvailable false（锁死） | 组合；撤回**在替换库上解析**；StartAvailable true |
| MX2 原库 → 字节相同的副本 | 拒绝（同 MX1） | **在副本上解析** |
| MX3 原库移开再回位（对照） | 解析 | 解析；锚私聊恢复普通 |
| MX4 首次决定、从未有库（可执行文件缺席） | 缺席时拒绝；换真实可执行文件后**仍拒绝**（锁死） | 缺席时拒绝；换真实可执行文件 → 组合 → 解析 |
| MX5 曾服务 → 删除 → 重启（真实可执行文件） | 不建库；拒绝；锚被围栏 | 重启**新建空库**；撤回解析；锚普通 |
| MX6 旧库（只有项目 q 的行）、无本交接证据 | 无凭证；决定挂起 drain_unconfirmed；撤回拒绝（锁死） | 决定**组合**；撤回解析 |
| MX7a 未排空（active launch + 活会话），原库在位 | 拒绝（审计计入 launch） | **解析**（无 launch 审计） |
| MX7b 未排空，换成另一份空库 | 拒绝 | **解析**（替换掩盖了未停止的 launch） |
| MX8 曾服务、重启时可执行文件缺席 | 挂起；拒绝；换真实可执行文件 → 组合 → 解析 | 挂起；撤回在可读的已排空库上解析 |

原项目之外：两版的挂起都只围锚私聊，另一私聊走普通路径（E3/E1 与 A2 FACT 两树通过——d2ecae2 的锚收窄与 6f68d71 的 M3 收窄在这一点上一致）；矩阵各例没有单独断言其他项目（未跑项）。陌生人的 p2p 来源在两版都由授权（`incomingAuthorized`：发送者须为 owner）在到达任何路由之前丢弃——既不服务也不围栏，不是任何一版的围栏成果（旧 M3 标题的"陌生人被静默围栏"是误归因，已改）。

各版独立反例（都有钉住的用例）：

- d2ecae2：**A** 五类锁死无产品内出口（MX1/MX4/MX5/MX6/MX7a；H5 在途轮次遇撤回后每次撤回都拒）；**B** 凭证自指（P5/E4：重新盖章的副本、空的白板盖章库都通过并"已排空"）；**C** 惰性盖章（P6）；**D** 被拒撤回退役路由（E6）；**E** 残余读者写库；**F** 普通入口：非法选择不再使激活失败（E2 CERT 分支——激活成功、选择被丢弃、路由挂起、stderr 一行；另一私聊普通、pilot 指令被拒），交接在效时普通入口永不服务（E1/E3b CERT 分支）；**G** 回复投递不确定时撤回也拒绝——替身固定回执 `FAKE-RECEIPT` 让同库的第二条回复 `receipt_conflict`、投递 `uncertain`，带记录重启后的撤回因 pendingOutbox 审计拒绝（触发条件是替身回执，不是产品缺陷；但审计把"投递不确定"当成"未排空"是真实后果）。
- 86f615a/6f68d71：**a** 停机期间的任何替换都被接受（MX1、MX2、MX7b）——打开时核 inode 只能证明"本进程打开时看到的是它"，对停机前的账本没有任何证明，正是协调者指出的缺口；**b** 删除 + 重启在新空库上解析（MX5），旧 claim 的拒绝随之消失；**c** 组合路由的撤回没有 launch/turn/outbox 审计（MX7a；H5：在途轮次被停止记 `uncertain`、回复丢失、撤回却报 true，跨重组）；**d** M3 收窄的回归（6f68d71）：没有 owner-pilot 锚的被占用目标挂起不可见——不围栏、无通知、面板无目标、owner 的新私聊直达终端（A2 occupied FACT；DESIRED A2 在 6f68d71 上 todo 失败，在 d2ecae2 上"已满足"跳过）；实现者自己的 `claude-atomic-host` 第 2/3 例与 `claude-atomic-suspend` 第 3 例因此在 6f68d71 上失败（3/2、2/1：被点名项目的新私聊到达旧终端），在 86f615a 上通过；**e** 非法选择使整次激活失败，爆炸半径是整个 worker（既有行为）。
- 共有：**S4R 黑洞**（entry-review FACT，两树通过）。组合路由的受信撤回先 `retire(binding)` → 会话 enrollment 持久撤销（`managed_enrollment_lifecycle` revoked，终态）→ 此后同一 chat 的任何组合都对新的锚来源持久 claim（`store.claimClaudeSource` 先于 `controller.enroll`）却从不派发（`authorization_revoked` 被当作 `ignored` 吞掉）：无回合、无回复、无通知、无诊断，普通路径拒绝，重投 duplicate，面板 composed；不撤回直接关闭不触发；删除账本是唯一出口。

最窄可采纳范围（两版各取成立的部分，缺一不可）：

1. Core 交接记录在首次建库成功时持久化账本身份（fileId：dev/ino/birthtimeNs 或等价），组合与撤回都对照 Core 而不是库内自述——同时消除 d2ecae2 的 B/C 与 6f68d71 的 a。
2. 记录带 fileId 而库缺失/身份不符 = 证明被破坏，拒绝；记录无 fileId 且无库 = 证明什么都没跑，允许撤回——d2ecae2 的 A 类锁死（MX4 首次建库失败、MX5 从未建成）由此有了出口，而 MX1/MX2/MX6/MX7b 仍拒绝。
3. 校验先于 `retire`，且交接撤回不持久撤销会话 enrollment（或新决定时重新启用）——消除 D 与 S4R。
4. 组合路由的撤回保留排空审计（launch/turn/outbox），并给 `uncertain` 轮次与不确定投递一条结清路径——6f68d71 的 c、d2ecae2 的 G。
5. 非交接组合不写凭证；残余读者只读、不迁移 schema。
6. M3 收窄须保留无锚目标的可见挂起（至少面板 + 一条通知）；实现者三例在 6f68d71 上的失败要先定取舍（改实现还是改期望）。
7. 普通入口对交接的建库规则要定取舍并写进发布说明：d2ecae2 的"只有首次决定建库"让普通入口永不服务交接（E1/E3b 在该设计下不可达）；6f68d71 让普通入口建库并服务。
8. 发布说明标注普通入口非法选择的行为差异（d2ecae2 丢弃选择继续激活 vs 6f68d71 整次激活失败）。

实际通过/未跑项：

- 同一组文件、两棵树串行终跑。d2ecae2：`claude-pilot-handover-entry-review` 18/18（E1/E2/E3b/M3/SW5×2 的 CERT 分支在内）、`claude-ledger-identity-matrix-review` 9/9、`claude-routing-review` 14/0/6 todo、`claude-atomic-suspend-review` 9/0/1 skip（DESIRED A2 已满足）、`claude-pilot-handoff-review` 6/0/1 todo（H5 desired）。6f68d71：同序 18/18、9/9、14/0/6 todo、9/0/1 todo（DESIRED A2 occupied 失败）、6/0/1 todo。
- 实现者套件（复跑，各自的导出树）：86f615a 上 `claude-atomic-host` 5/5、`claude-atomic-suspend` 3/3、`claude-routing-entry` 8/8；6f68d71 上 `claude-atomic-host` 3/2、`claude-atomic-suspend` 2/1（都是 M3 收窄所致）、`claude-routing-entry` 8/8（此前一次 7/1 "unknown first-turn result" 复跑未复现，时序敏感）。6f68d71 同一导出树上另 11 套全部 exit 0：`claude-handover-window` 10/10、`owner-pilot-claude-handover-entry` 3/3、`claude-handover-switch` 4/4、`claude-handover-boundary` 2/2、`owner-pilot-claude-handover` 3/3、`owner-pilot-pair-bundle` 2/2、`owner-pilot-atomic-predecessor` 3/3、`owner-pilot-v6-fallback` 2/2、`pilot-settlement` 4/4、`claude-managed` 15/15、`claude-pilot-handoff` 10/10（与上面三套合计 14 套串行，那一轮的 `claude-routing-entry` 即上述 7/1；86f615a 上复跑的是上面三套）。
- 未跑：86f615a/6f68d71 的 `npm run check` 与打包入口全套（实现者自报，未复跑）；`claude-handover-identity-review`（d2ecae2 专用）在 Claude 谱系上不适用；矩阵未单独断言其他项目；d2ecae2 的 WS 级套件以上节记录为准，本次未重跑；真实模型、真实飞书、生产写入一律未跑。
- 结论：两版都不满足合并前提。d2ecae2 不可合并（上节）；86f615a/6f68d71 的撤回边界对停机期间的替换与删除没有证明（MX1/MX2/MX5/MX7b），M3 收窄有无锚回归并打破实现者自己的三例；S4R 两版共有。不动生产。

## 6427ce5 独立复验（停机围栏 K1/K2；退役保留 enrollment，S4R 消除）

实现者 `msg_439210328a43`：S4R 修复与 K1/K2 停机围栏已提交 6427ce5（基线 6f68d71，未推送未部署），请复核并重新登记 S4R FACT；计划 ①②③ 随后由协调员裁定（`msg_c0f14f452b31`：①② 可做，③ 是 Core 扩展并带否决项，①→②→③ 各自独立提交；四条合并前提见 `msg_2e77a0a97589`：撤回先验证并结清再改路由、被拒不退役、账本不自证、新决定不复用已撤销的 enrollment）。方法同前（`git archive` 导出树、node v25.2.1、`--test-concurrency=1 --test-isolation=none --test-reporter=tap --test-force-exit`、回环模型 + 隔离飞书替身、WS 级真实 CLI 2.1.81、生产不动）；新增设计条件 `RETAIN`（退役走 `controller.stop(…, true)` 保留 enrollment）。

机制（读码）：`retire(binding)` 改为停会话、保留 enrollment——S4R 的根因是 enrollment id 由 profile/project/channel/owner/app 派生，持久撤销后同一 chat 的后续组合绑定同一 enrollment、claim 每个新来源再以 `authorization_revoked` 拒绝；退役的绑定只由自己的 retired 状态与策略检查围住。停机围栏：停机已开始后受信决定/撤回被围栏的库事务以类型化拒绝 `atomic_cleanup_unconfirmed` 浮出（决定不留半写记录，撤回保持记录在效且 launch 已确认停止），停机后不再组合，关闭实例上被边界持有的来源显式拒绝 `claude_handover_source_unconfirmed`（不确认、不 claim、不回合、不发送），下一激活对重投恰一次服务；分离的 `finally` 上的未处理拒绝被消费。K1/K2 只有实现者自己的用例（`claude-handover-window`：2905fe5 导出树上复跑 12/12、aa9b110 上 15/15），本次未另写独立用例（未跑项）。

改钉与结果（串行）：

- `claude-pilot-handover-entry-review` 18/18。S4R FACT 按 RETAIN 翻转并通过：新实例里后来的决定组合并服务锚私聊的及时来源——各一次、重投 duplicate——经撤回保留的 enrollment（一条 enrollment、无 lifecycle 行、三条 dispatch）；它自己的撤回解析，之后的来源走普通路径、不再 claim。红侧：同一文件在 6f68d71 与 d2ecae2 的新导出树上 S4R 仍是黑洞事实，`REVIEW-FACT S4R` 各 1/1（钉未前移）。
- `claude-routing-review` 15/0/5 todo：S1/S1b/S4/S6 FACT 按 RETAIN 翻转（孤儿 launch 记 stopped `close_unconfirmed`，重载自己的 launch active 并持有工作区预留；授权丢失走 retire → 撤回解析），S4 desired 成为真实通过；余下 todo：S1 desired、S2、S3、wrong-binding、S7 desired。红侧：6f68d71 与 d2ecae2 上受影响五例各 4/0/1 todo（S4 desired 仍 todo）。
- 复核中纠正了自己的一处误判：S4 首次失败（1 !== 0）我以为是 `privateInputs`，栈与两树文件比对证明是 `ledger.reservations.length`——RETAIN 下服务新来源的 launch 合法持有预留，钉为 `RETAIN ? 1 : 0`。
- 替身回执的容量边角（登记）：替身对每次发送回同一个 `FAKE-RECEIPT`，同库第二条回复起 `receipt_conflict`、投递 `uncertain`；两条 uncertain 投递占满两个容量槽，第四条回复在发送前 `capacity_exhausted`，ingress 回调被拒绝而不是结清。6427ce5 上撤回在 uncertain 投递下仍解析（aa9b110 起改为拒绝，见 aa9b110 一节）。
- 实现者套件在 6427ce5 导出树上（改钉前的首次完整跑，串行）：window 12/12、routing-entry 8/8、switch 4/4、handover-entry 3/3、pair-bundle 2/2、pilot-handoff 10/10、executor 100/100、context-control 7/7；`claude-atomic-host` 3/2、`claude-atomic-suspend` 2/1——即 6f68d71 的 M3 收窄三例，6427ce5 以 6f68d71 为父、原样继承，不是 6427ce5 的回归，由 ①（2905fe5）修复。我的套件改钉前：entry 17/1（S4R）、routing 10/4/6 todo（S1/S1b/S4/S6 翻转前的旧钉）；改钉后即上面的数字。

## 2905fe5 独立复验（①：无锚被占用目标的可见挂起恢复）

实现者 `msg_12d14aea1436`：① 已提交 2905fe5（基线 6427ce5，独立提交，生产未动），请复核并重新登记 M3。机制（读码）：挂起路由的 `claims()` = 残余 claim ‖（`occupied(p) && (anchor === undefined || chatId === anchor)` 且不是 pilot 指令）——有受信锚时围锚私聊，没有时围 owner 的私聊（ingress 只放行 owner 的来源），从不围提案点名的 chat；owner 每个 worker 生命周期被告知一次，围栏每目标在 stderr 诊断一次（面板的单项目路由键仍绑定锚、不扩展）；旧 claim 一律拒绝、pilot 指令永不 claim、有锚项目的另一私聊保持普通路径。

结果（2905fe5 导出树，串行）：

- `claude-pilot-handover-entry-review` 18/18，其中 M3 FACT（无锚被占用目标：组合期拒绝、无账本行；记录在效 → 目标可见挂起，owner 被告知一次、新私聊围栏、无终端输入无回合；受信撤回同实例释放，新来源普通路径）在 2905fe5 上直接通过——6f68d71 上失败的 desired 形状。M3 重新登记为已验证行为。
- `claude-atomic-suspend-review` 9/0/1 skip：DESIRED A2 occupied 被套件按设计条件标为「已满足」跳过（0.17 ms），不是我的用例真实通过；事实由上面的 M3 与实现者 `claude-atomic-suspend` 第 3 例承载。
- 实现者第 3 例（`claude-atomic-suspend`）随行为改写：用例改题，原有行为期望（围栏、告知一次、旧 claim 仍拒、无关项目服务）不变并回绿，新增断言（诊断恰一行、组合诊断未被围栏行替代、快照无 `ownerPilotClaudeRouting` 键），bundle guard 按新的 `claims()` 形状重钉（`git show 2905fe5` 的删除行只有旧 guard、旧注释与旧的 console.error 捕获）。对「实现者三例在 6f68d71 上失败」的取舍是改实现（恢复围栏与通知）而不是放宽期望；新行为由 M3 独立验证，取舍可接受。
- 其余（我的）：矩阵 9/9、路由 15/0/5 todo、handoff 6/0/1 todo（H5 desired）、switch 4/0/1 todo、settlement 5/0/2 todo。实现者套件：window 12/12、routing-entry 8/8、switch 4/4、handover-entry 3/3、pair-bundle 2/2、atomic-host 5/5、atomic-suspend 3/3、pilot-handoff 10/10、executor 100/100、context-control 7/7、claude-managed 15/15、handover-boundary 2/2、owner-pilot-claude-handover 3/3；`conversation-store` 10/3 是我的运行参数造成的：`--test-isolation=none` 下该套件 fork 的 SQLite 对端进程以码 1 退出（`SQLite peer … closed 1/null`），默认进程隔离下 13/13（2905fe5 与 aa9b110 两树同法复核），不是回归。

## aa9b110 独立复验（②：撤回先证明再改路由；被拒不退役；仅正向证明结清）

实现者 `msg_07bde56054bf`：复验 ②（撤回拒绝不改变绑定、仅正向证明结清），范围 H5 / MX7a / MX7b / 「停机换库删库却能撤回」/「在途仍报成功」/ 被拒撤回，按 d8713f8 的 MX 矩阵逐项给结论。基线 2905fe5（①），再前 6427ce5；未推送未部署；真实 ST 仍固定 a0b5477。设计条件 `SETTLE`（`export function settleWithdrawnClaudeTurns` 存在）。

机制（读 `git show aa9b110`，+557/−68）：

- 组合路由 `withdraw(p)` 的顺序：`assertLedgerFile` → `within(binding.chain, 30 s)` 等在途轮次 → `stopBinding`（每个 enrollment `controller.stop({enrollmentId, reason:"revoked"}, true)`，allSettled，同一时刻只停一次；rejected/orphaned 记 `binding.unconfirmed`）→ 再次 `within(binding.chain, 30 s)`，仍不空闲抛 `claude_handover_turn_in_flight` → `assertLedgerFile` → `unconfirmed` 即 drain_unconfirmed → `settleWithdrawnClaudeTurns` 被拒即抛（`claude_handover_drain_unconfirmed` / `claude_handover_send_unconfirmed`）→ `retire(binding)` → `assertLedgerFile` → 返回 `{abandoned: n}`（原为 `true`）。
- `settleWithdrawnClaudeTurns(store, p)`：未完成且未结清的轮次 → `interrupted`（只有完成才会创建回复，所以未完成即无回复可发）；回复投递 `sent` 跳过，`pending && attemptId === null` → `unsent`，其余（sending/uncertain）计 unknown；有未停止的 launch 或 writer 未释放 → `{settled: [], refused: drain_unconfirmed}`；有 unknown → `{settled: [], refused: send_unconfirmed}`；否则事务写入 `claude_withdrawn_turns`（INSERT OR IGNORE）。
- 挂起路由的残余：`notStopped` 删除，`settle(p)` = 同一结算（库仍以完整可写方式打开——实现者自报留给 ③）。
- 处理器：`drained = await claudeRouting?.withdraw?.(p)` → 记录撤回 → `drained.abandoned` 时一行 `Claude 私聊撤回：项目 p 有 n 个轮次结清为未回答（已中断或未尝试发送），来源见账本 claude_withdrawn_turns；其余回复均已送达。`；catch 记一行：`drained` 为真 → `…路由已排空，但交接记录撤回失败（code）；记录与其围栏保持。`，否则 `…私聊撤回被拒（code）：项目 p 的路由与交接记录未变，被持有的私聊来源按原路径处理。`，释放边界后重抛。处理器返回记录的回执（`{…, withdrawnAt}`），结清数只在诊断与面板里；`status()` 新增 `abandoned`（`claude_withdrawn_turns` 行数，按项目累计）与 `unconfirmed`（sending/uncertain 投递数），快照仅在 >0 时带出。

逐项结论（都是 aa9b110 导出树上串行跑出的钉）：

| 请求项 | 结论 | 证据 |
|---|---|---|
| H5 在途轮次遇撤回 | **关闭** | handoff-review H5 FACT 改钉通过、**H5 desired 去掉 todo 真实通过**：撤回持有边界等待在途轮次（有界），owner 的回复落地并送达后才解析，`{abandoned: 0}`，无结清行、无诊断；跨重组相同。entry-review WX2 同形：释放模型后 30 ms 解析，1 轮次 completed、1 投递 sent、下一来源普通路径 |
| 在途仍报成功 | **关闭** | 从不结束的轮次：撤回等满 30 s（实测 30036–30051 ms）后停会话、把该轮次结清为未回答、带计数解析——`{abandoned: 1}`，面板 `abandoned: 1`，账本一行 `interrupted`/来源，恰一行诊断；无回复无通知，来源保持 claimed、重投不回合，下一来源普通路径，enrollment 保留（H5b、WX3） |
| 被拒撤回 | **关闭** | WX1：投递 `uncertain`（带尝试）时撤回在改记录与路由之前拒绝 `claude_handover_send_unconfirmed`——一行诊断、记录在效、路由 composed 且继续服务（新来源经保留的 enrollment 的新会话回合并答复）、不重发、无结清行、边界释放；第二次撤回同样拒绝；`unconfirmed: 2`、无 `abandoned` 键；一条 enrollment、无 lifecycle 行 |
| MX7a 原库未排空、在位 | **关闭** | 撤回改为拒绝 `claude_handover_drain_unconfirmed`：记录在效（StartAvailable false）、路由仍 composed、launch 行不被改写（仍 active）——此前解析（6f68d71 的 c） |
| MX7b 未排空、换成另一份空库 | **仍未关** | 替换库没有 launch 行，撤回在替换库上解析——留 ③（打开时核身份对停机期间的替换没有证明） |
| 停机换库/删库却能撤回 | **仍未关** | MX1（替换为有效 SQLite）、MX2（字节相同副本）、MX5（删除后重启新建空库）、MX6（旧库无本交接证据）在 aa9b110 上撤回仍解析；MX4/MX8 形状不变——留 ③（Core 记录持久化 fileId） |

其余翻转与登记：

- entry-review S4R 在 aa9b110 上：三份回复后面板多出 `unconfirmed: 2`——替身固定回执的产物，不是缺陷，但撤回因此会拒绝（即 WX1 的事实）。为让「干净撤回」可复现，S4R 在 SETTLE 下改用逐次唯一的替身回执（真实飞书的形状；`managed()` 新增 `receipts: "unique"`）：三份投递 `sent`、无 unconfirmed、第二次撤回解析且无诊断。
- SW5 两种形状翻转：挂起路由的撤回被拒时处理器现在记一行 `私聊撤回被拒（claude_handover_drain_unconfirmed）…`（此前两个处理器都不记，被拒在 stderr 上不留痕）；记录、围栏、面板不变。可观测性改善。
- SW5 改钉的一处自纠（评审侧，非产品）：37e0b40 的改钉把「被拒前的末行」切片放在被拒撤回之前计算，而 d2ecae2 的处理器在被拒时重建挂起路由、恰在此刻追加一行残余诊断（它自己不记拒绝）——于是同一文件在 d2ecae2 导出树上 SW5×2 失败（完整入口套件 22 例 16/2/4 skip，矩阵 9/9；此前的红侧复跑只跑了 S4R，没覆盖到）。现改为：被拒前的末行在三种形状下都是恢复决定的失败组合行；被拒撤回新增的行按谱系分钉——aa9b110 恰一行拒绝、d2ecae2 恰一行重建残余、更早的 Claude 谱系不新增。以最终文件串行复跑：SW5×2 在 6f68d71、6427ce5 各 2/2；完整入口套件 d2ecae2 22 例 18/0/4 skip（WX1–WX4 按 SETTLE 条件跳过）、2905fe5 同、aa9b110 22/22。
- **WX4（新 FACT，观察项）**：被拒的撤回并非「什么都没变」——`stopBinding` 先于结算。WX1 的形状加上一个在途轮次：撤回等满 30 s（30033 ms）、停掉会话（launch `stopped`，轮次行 `uncertain`、ingress 回 `received`）、然后因早先的不确定投递拒绝；面板 `{composed, unconfirmed: 1}` 无 `abandoned`、无结清行、无回复无通知；绑定继续服务，第二次被拒的撤回仍不结清它。被切断的轮次要等后来一次成功的撤回才结清为 interrupted，此前既不计数也不告知 owner。
- 读码登记（未跑）：① 第二次有界等待仍不空闲抛 `claude_handover_turn_in_flight`（排在已停轮次后面的来源在新会话里继续跑）——未写用例；② 不确定投递没有产品内对账路径：`sending/uncertain` 永不结清、永不重发，撤回对同一账本永久拒绝（d2ecae2 的 G 类锁死，现在是有意设计；WX1/WX4 的第二次拒绝），需要给操作员一条对账入口或写明手工步骤；③ 轮次行停在 `uncertain`（`physical_stop_unreconciled`），结算行写 `interrupted`——同一事件两套词汇，只有从未提交的轮次才直接记 `interrupted`；④ `abandoned` 按项目跨撤回周期累计（H5b 的重组后仍为 1）；⑤ 结清只有 stderr 一行与面板计数，owner 不被告知哪条消息未回答；⑥ 挂起路由的结算经完整可写的残余 store 写库（实现者自报，③）。

数字（aa9b110 导出树，串行）：`claude-pilot-handover-entry-review` 22/22（18 + WX1–WX4；S4R、SW5×2 改钉）、`claude-pilot-handoff-review` 8/0/0 todo（H3 返回形状改钉、H5 FACT 改钉、H5 desired 真实通过、H5b 新增）、`claude-ledger-identity-matrix-review` 9/9（MX7a 改钉）、`claude-routing-review` 15/0/5 todo、`claude-atomic-suspend-review` 9/0/1 skip、`claude-handover-switch-review` 4/0/1 todo、`pilot-settlement-review` 5/0/2 todo。实现者套件：window 15/15、routing-entry 8/8、switch 4/4、handover-entry 3/3、pair-bundle 2/2、atomic-host 5/5、atomic-suspend 3/3、pilot-handoff 10/10、executor 100/100、context-control 7/7、claude-managed 15/15、handover-boundary 2/2、owner-pilot-claude-handover 3/3（与自报一致）；`conversation-store` 10/3 同上为隔离参数产物，默认隔离 13/13。改钉后的同一组文件在 2905fe5 导出树上串行复跑：entry 22 例 18/0/4 skip（WX 按条件跳过）、矩阵 9/9、handoff 6/0/1 skip/1 todo；6427ce5 导出树上 S4R + SW5×2 3/3；d2ecae2 导出树上（最终文件）entry 22 例 18/0/4 skip、矩阵 9/9，6f68d71 上 SW5×2 2/2——aa9b110 之前的钉未变。

取舍与合并前提：协调者四条合并前提中，「撤回先验证并结清再改路由」「被拒不退役」在 aa9b110 上成立并有钉；「新决定不复用已撤销的 enrollment」自 6427ce5 成立并有钉；「账本不自证」仍是 ③——MX1/MX2/MX5/MX6/MX7b 在 aa9b110 上仍解析。③ 开工前须定的两点：不确定投递的对账路径（否则一次未知发送就让交接永久撤不回），以及被拒撤回切断在途轮次时至少计数或告知。未经共同验证不合并；不动生产；真实 ST 仍固定 a0b5477。

③ 二轮设计（邮箱旁听，非派给我）：实现者 `msg_f0caeb9d6cd1` 提出 Core 持久创建意图 → 排他创建 → 身份固定 → 之后才处理来源，协调员 `msg_e9137b365bec` 批准 ①②⑥⑦ 最小范围、否决无 fileId 时凭 stamp 认领、接管命令本轮不做，再经 `msg_575011e78dba` / `msg_b306b7b2f8d8` 收紧为「持久阻塞一经写入不自动解除」；实现者 `msg_5389dbece5f7` 据此实现中（实现者工作区已有未提交改动）。对照上面的两点：④ 不做接管后，固定身份账本上的一次不确定投递在 ③ 下仍无任何出口（原库回位不能解决——原库从未离开；移走反而落入「缺失/不符 → 拒绝」）；设计的崩溃窗口表没有「投递结果未知」一行；WX4 的计数/告知也不在设计内。身份是物理身份（dev/ino/birthtimeNs），对已固定账本的原地改写不作证明——应写入验收说明。③ 落地后须按 MX 矩阵逐例复验，并补钉：不确定投递的出口、被拒撤回切断在途轮次的处置、Core 有记录后普通入口的行为（⑤ 严格变体）。

## 9df8aed → b9c681d → 33bbd2e 独立复验（③：账本以物理文件身份取得信任；Core 未验证的路径记 blocked；排队未启动的来源标为未服务）

协调者派发 `task_61c73f39ac46` / `ctx_b017c82cea12`，指令 `msg_9bc37eea8416`：保留 9df8aed 上的红证据；D1（旧来源落入普通路径）在 b9c681d 上复验「被替换」与「被阻塞」两种情形（旧已答来源与受影响范围都不得进普通路径，另一绑定/项目照常写入）；排队「已 claim 无 turn」只核对单独的持久未服务记录、重启可见、仍去重——以 fenced trace 充当修复不可接受；窄修 SHA 到达前先交身份五项与 b9c681d 结果；不重跑真实 ST。实现者 `msg_34182bfe6ce8`：终版 33bbd2e，请按 MX 矩阵逐例复验并补钉其五点中的 1–4。谱系：6427ce5 → 2905fe5（①）→ aa9b110（②）→ 9df8aed（③，11 文件 +2278/−194）→ b9c681d（③b，6 文件 +195/−32）→ 33bbd2e（③c，4 文件 +138/−4）→ 09c8473（仅发布说明 `docs/claude-private-chat-release-notes.md`，123 行）。全部在 `git archive` 导出树上执行（`/tmp/node31` 9df8aed、`/tmp/node33` b9c681d、`/tmp/node34` 33bbd2e），node v25.2.1，`--test-concurrency=1 --test-isolation=none --test-force-exit`，回环模型 + 隔离飞书替身，WS 级用真实 CLI 2.1.81；生产不动、无真实消息、未重跑真实 ST；实现者仓库只读。

**复验期间实现者分支继续前进（未经我验证，不记入本节结论）**：`edf5a0c`（17:05，`runtime.mjs` 的 `terminated` 判定从 `blocked && faultCode === "sdk_failed"` 放宽到任何 `blocked`——宿主自围栏并丢弃 worker 的连接也算死传输）与 `663aca2`（17:07，账本不可写时边界持有的副本显式拒绝）；两者不触碰账本身份、撤回顺序或排队标记的代码路径，但 D1/排队标记的结论只在 33bbd2e 上成立。复验结束时工作区另有未提交改动（`src/main.mjs` +5/−1、`src/managed-claude-ledger.mjs` +106、`src/managed-claude-routing.mjs` +33，疑为 D1 窄修在途）——未公告、未提交、未测；窄修 SHA 到达后按本节同例回归。

**身份五项（协调者点名；33bbd2e，逐项有钉）**：

1. **身份是物理身份，固定在创建时**：`ensureClaudeLedger` 以 `dev/ino/birthtimeNs` 计算 fileId，Core `claudeLedger` 记录 `{phase:"fixed", fileId, generation}`；重启只恢复身份相符的文件（`claudeLedgerTrust`），任何其它文件（副本、替换、目录、旧库）拒绝且不触碰。钉：U1（五个步骤逐个 SIGKILL 后重启都回到 fixed、同一 fileId/generation）、MX1/MX2/MX5/MX6/MX7b（拒绝码与「被拒文件不变」）、U2（原库回位即组合）。
2. **创建是排他的、可崩溃恢复的**：意图 → 独占临时文件（`wx`、0600）→ 在 Core 记录临时身份 → 发布（硬链、不覆盖）→ 删除临时名 → 在 Core 固定。五个崩溃点（intent/created/recorded/published/installed）各自重启后的盘上形状：`[0,0,false] / [0,1,false] / [1,1,false] / [1,1,true] / [1,0,true]`（temp 记录数、目录里 temp 数、路径上是否有文件），on-disk Core 仍 phase intent；重启一律 fixed，**未被记录的残留临时文件不被删除**（实现者选择保留，可接受，运维需知目录可能留 `.tmp`）。
3. **拒绝不在原位写任何东西**：U2/U2b 以 state.json 的 sha256、目录项 + inode、账本 sha256 / user_version / 表集合做指纹——替换、阻塞（含普通规则）、普通入口的 `_untrusted` 观察之外，拒绝前后指纹不变；唯一写盘的是「首次见到未验证路径」时写入的那一条 blocked 观察（设计如此，`stateBefore` 前后不同）。
4. **残余读者只读**：`openManagedClaudeClaims` 对 fixed 文件以 `readOnly:true` 构造（不 chmod、不建表、不迁移）；U3 两次 `settle` 都返回 `{settled: [], refused: null}` 且指纹不变。备注（非缺陷）：对一个「Core 已 fixed 但缺当前表」的文件，`retained`/`settle` 抛 `ERR_SQLITE_ERROR`、文件不动——今天不可能出现这样的文件（fixed 只在本次创建时发生），前向兼容备注。
5. **物理身份 ≠ 防篡改**：对已 fixed 账本的**原地改写**不作证明（MX1 的字节相同副本是从路径外拷贝、inode 不同才被识别；原文件不动字节地被改写——如 SQLite 原地写——不改变 inode/birthtime，身份仍相符）。钉住的是「替换/删除/旧库」三类，不钉「原地改写」。发布说明 §4 如实登记为限制。

身份五项在三个版本上一致（单元套件 U1/U2/U2b/U3 在 9df8aed/b9c681d/33bbd2e 结果相同；record-only 相关的 U2 分支与 U4 自 b9c681d 起才有对象，9df8aed 上按旗标跳过）。

**MX 矩阵逐例（33bbd2e）**：MX1 被替换 → 路由 `suspended/claude_handover_ledger_replaced`、围栏、撤回拒 `_replaced`、记录 1 条、副本不动；MX2 字节相同副本 → 同 MX1；MX3 对照 → 组合；MX4 可执行缺失在建库之前（`ledgerCreated:false`）；MX5 删除 → 拒 `_replaced`、不建新库；MX6 旧库 → 首次 `_untrusted` 记 blocked、重启后 `_blocked`、拒；MX7a 对照 → 撤回解析；MX7b 未排空 + 被替换 → 拒 `_replaced`；MX8 不变量（记录 1 条、路径文件不动）。九例中拒绝类（1/2/5/6/7b）的「被拒文件不变」由 U2/U2b 的指纹法独立证实，MX 用例本身只断言记录与路由状态；拒绝码在三个版本间稳定（MX6 的 `_untrusted`→`_blocked` 顺序不变）。

**D1（旧已答来源落入普通路径）——门槛未过，b9c681d/33bbd2e 上有改善但有残留**：

- 9df8aed（保留的红证据）：被替换/被阻塞路径上的普通入口把旧已答来源重投（同 ID 或新 eventId）→ `received` → 普通路径再处理一次；新来源同样落普通路径；q 照常；仅一行诊断「旧 claim 暂无法拒绝普通路径，其他项目照常」。受影响范围：只在普通入口（无 Claude 选文件、无在效交接记录）、且 Core 码为 `replaced`（fixed 身份，路径上是副本/他文件/被删）或 `blocked`（未验证的旧库）；`pending` 同码但 intent 阶段不可能有 claim。不存在的面：交接记录在效时由记录围栏锚聊（E3b）；选文件存在时由挂起路由的 claims 门拒绝（D2 前半）。实现者 D2 没钉「旧库 claim 的来源 → `received` → 普通路径」这一步，我以探针复现。
- b9c681d/33bbd2e（文件在路径上）：B9-a（fixed 身份，路径上是字节相同副本）、B9-b（blocked 路径，旧库在路径上）**绿**——旧已答来源 `ignored`（同 ID / 新 eventId 都一样）、新来源 `ignored`、pilot 指令被拒、另项目 q `received`、Core 照常写（`setProjectStatus("q","paused")` 落盘）、恰一行诊断点名 p、目录无临时库；另一绑定/项目照常写入成立。
- **b9c681d/33bbd2e（路径为空）——红，仍在**：B9-c（fixed 账本被真删）、B9-d（blocked 路径的旧库被移走）——旧已答来源 `received`（重投被再处理一次）、新来源 `received`、无诊断、q 照常。根因：`openManagedClaudeClaims` 在 `!existsSync(file)` 时返回 null（`managed-claude-routing.mjs:968`），`main.mjs` 的三处 `existsSync` 门（676/910/957 行）**路径上没有文件就没有残余读者 → 记录点名的项目没有围栏 → 其私聊来源走普通路径，且无诊断**。触发条件：fixed 账本被删、或 blocked 轻库被清走（blocked 路径的文件被移走后 Core 记录仍在，但没有任何读者打开它——没有残余读者就没有围栏）。

- 根因是**围栏由「读者是否存在」决定，而不是由 Core 记录决定**：记录在而文件不在，正是「身份失配」的最强情形，却恰是唯一没有读者的情形。③b 的 record-only 残余（`recordOnlyResidual`）只在 `trust.code` 存在时构造，而工厂在文件不存在时先返回 null。单测级同样事实：U5 FACT（fixed 被删 → `claudeLedgerTrust` 为 `_replaced` 但读者 null；blocked 被移走 → `_blocked` 但读者 null），U5 desired（读者非 null 且 claims 对 p 为 true）todo 红。出口：blocked 永不自动解除（设计如此）；fixed 被删时原库回位即恢复（U2），否则无产品内出口。
- 门槛裁定：协调者的门槛是「旧已答来源与受影响范围都不得进普通路径」——b9c681d/33bbd2e 在**文件在位**时满足，在**路径为空**时不满足；D1 未过，须窄修（残余读者按 Core 记录而非按文件存在构造，或在三处 `existsSync` 门上补「记录在而文件不在 → 拒绝 + 诊断」）。探针体保留在 `/tmp/probe-d1x-b9-body.mjs`（构造：实现者 `claude-routing-entry` 套件前 455 行 + 该体，`--test-name-pattern="PROBE B9"`），窄修 SHA 到达后同例回归。

**排队「已 claim 无 turn」（③c，33bbd2e）——按协调者三条核对，成立**：

- 事实（探针 WQ-33 与实现者第 11 例同形）：om_new1 被模型扣住期间 om_new2 到达（链上排队，`pending 2`，**尚未 claim**——claim 在 `turn()` 开始时写入，不在入队时）；撤回等一个 30 s 上界（实测 30041 ms）后解析 `{abandoned:1, neverServed:1}`；om_new1 `uncertain/physical_stop_unreconciled`、结清为 `interrupted`；om_new2 在停机后轮到自己时 claim，dispatch 被 `session_conflict` 拒绝（launch/session 皆 null），无 turn 行、无发送。
- (1) **单独持久记录**：`claude_fenced_sources` 一行 `reason='withdrawn_before_turn'`——与 `transport_terminated`（未 claim 的 unserved 痕迹）不同 reason、不同计数：`status().neverServed` 独立于 `unserved` 与 `abandoned`（H6：`fenced 1 / unserved 0 / neverServed 1 / abandoned 1`）。表与 fenced trace 共用，但 reason 与计数各自独立，不混入 `unserved`/`abandoned`。协调者裁定（`msg_83b992767c53`）：同意以独立 reason + 计数复用现有表，不需要新表；B9-c/d 与受查分支已交实现者窄修，窄修 SHA 到达后按原 B9 a–d 复跑，再核对面板/诊断在可行的最小夹具上的呈现。
- (2) **重启可见**：同记录同账本重启 → `active, fenced 1, neverServed 1, abandoned 1`，围栏行与 `fenced_at` 不变（H6、WQ-33）。
- (3) **仍去重**：退役路由上同 ID 重投 `ignored`；重启后 timely 重投 `duplicate`（由 claim 拒绝——注意实现者自己第 6 例的重启重投得到 `ignored` 是 `before_handover` 时间围栏，不是 claim；两条路都保证「永不重放」）；`claims()` 门对 om_new2 为 true（普通路径被拒）；`h.claims(again,"om_new2")` 为 true。第二次撤回 `{abandoned:0, neverServed:0}`，标记不重写。
- 被拒而不停机的撤回不标记（H6b：审计 ① 在 `ended` 不确定时立即拒绝 `claude_handover_send_unconfirmed`、什么都没停 → `neverServed 0`、`marks []`，被扣的与排队的来源随后正常轮转、三条投递 `["uncertain","sent","sent"]`）。
- 回执口径：入口对 om_new2 的 `receive` 回执是 `received`——账本是事实，回执不权威；main.mjs 面板的 `neverServed` 与诊断行（`…有 N 个已认领但从未启动的来源标为未服务…保持去重，不重放。`）无人钉（我的入口 harness 排不出排队来源；真实入口能否排出来未证实）。
- 发布说明 §10.6 如实登记：never-served 无恢复路径（人工对账）。

**撤回顺序（③c 的 `withdraw`，`managed-claude-routing.mjs:869–926`）**：`assertLedgerFile` → 审计 ①（`ended` 不确定 → 立即拒绝，什么都不停）→ `within(chain, 30 s)` → 审计 ②（链已静而仍有 `sending`，或任何 `uncertain` → 拒绝，什么都不停）→ `stopBinding` → `within(chain, 30 s)` 不静则 `claude_handover_turn_in_flight`（此时已停机，在途轮次已被切断——这一支仍是「被拒撤回切断在途轮次」，发布说明登记）→ `assertLedgerFile` → `neverServed` 标记写入 → `binding.unconfirmed` 抛 → 结清 → 审计 → `retire`。标记先于 `binding.unconfirmed` 抛——停机后的拒绝让标记持久（真实、幂等），不依赖撤回本身成功。标记的判定：`claudeClaimedNeverStarted(projectId)` = 有 claim 无 dispatch 行、或 dispatch `launch IS NULL AND session IS NULL AND code IS NOT NULL` 且无 turn，排除已围栏者。

**WX4（被拒撤回切断在途轮次）**：WX1 形状（一条未知投递 + 一个不结束的轮次）下的撤回在 9df8aed 起由审计 ① 立即拒绝（< 5 s，实测 2 ms 级；轮次既不等待也不切断，会话照常，`turns ["completed","completed","submitting"]`，无结清、无撤回记录、一行拒绝）——入口 WX4 改钉为 FACT，H6b 在路由级钉同一事实。仍在的部分：`claude_handover_turn_in_flight` 这一支发生在 `stopBinding` **之后**，在途轮次已被切断且不结清、不计数（发布说明 §4 如实登记，无钉）。


**数字（串行，逐套；我的套件 + 实现者套件，导出树）**：

- 33bbd2e（`/tmp/node34`）我的：`claude-ledger-identity-core-review` 6/0/1 todo（U5 desired 红，按设计 todo）、`claude-ledger-identity-matrix-review` 9/9、`claude-pilot-handoff-review` 10/10（H6/H6b 新钉）、`claude-pilot-handover-entry-review` 22/22（SW5×2、WX1、WX4 改钉）、`claude-routing-review` 15/0/5 todo、`claude-atomic-suspend-review` 9/0/1 skip、`claude-handover-switch-review` 4/0/1 todo、`pilot-settlement-review` 5/0/2 todo。`claude-handover-identity-review` 0/1 是我的误配：该套件钉的是 d2ecae2（DeepSeek 凭证版，`inspectManagedClaudeLedger` 导出），不在 ③ 谱系上运行，不计入产品事实。
- 33bbd2e 实现者（与发布说明一致）：`claude-ledger-identity` 13/13、`claude-pilot-handoff` 13/13（含 60–95 s 双上界例，实测 130 s 套件）、`claude-routing-entry` 10/10、`claude-handover-window` 17/17、`claude-managed` 15/15、`claude-handover-switch` 4/4、`owner-pilot-claude-handover-entry` 3/3、`claude-atomic-host` 5/5、`claude-atomic-suspend` 3/3、`claude-handover-boundary` 2/2、`claude-handover-proposal` 2/2、`owner-pilot-pair-bundle` 2/2、`claude-live-credential` 8/8；`conversation-store` 10/3 是运行参数造成的（`--test-isolation=none` 下该套件 fork 的 SQLite 对端进程以码 1 退出，`SQLite peer … closed 1/null`，与 aa9b110 两种树上的记录相同），默认进程隔离下 13/13，不是回归。
- b9c681d（`/tmp/node33`）：`claude-pilot-handoff-review` 8/0/2 skip（H6/H6b 按 `NEVER` 旗标跳过）、`claude-pilot-handover-entry-review` 22/22；单元 `claude-ledger-identity-core-review` 6/0/1 todo（U5 同红；本轮早先单独跑，不在串行脚本内）。
- 9df8aed（`/tmp/node31`）：`claude-pilot-handoff-review` 8/0/2 skip（同上）、`claude-ledger-identity-matrix-review` 9/9（MX1 的「另一私聊」期望为 1——record-only 残余是 ③b 才有的，9df8aed 上另一私聊仍走普通路径）、`claude-pilot-handover-entry-review` 22/22；单元 `claude-ledger-identity-core-review` 4/0/3 skip（U2 的 record-only 断言、U4 在 9df8aed 上无对象；本轮早先单独跑）。

**范围扩大备注（③b，有意为之，已在 MX1 改钉）**：record-only 残余把记录点名的**项目**的全部私聊来源都留在普通路径之外（`claims(projectId)` 对该项目的所有私聊为 true），不只锚聊——9df8aed 上「另一私聊普通」（MX1 `otherChatOrdinary` 1），b9c681d 起 0。实现者在 b9c681d 说明中点名了这一取舍（记录点名的项目、其他项目照常）；它是 blocked/replaced 状态下的保守选择，与 3a4777a 起记录围栏「按项目」的口径一致，可接受，须写入发布说明。

**登记口径（实现者 `msg_34182bfe6ce8` 的五点）**：

- 1 未知投递无产品内出口——发布说明 §4 人工对账路径；登记「未闭环 / 人工」。我的钉：H6b、WX1（审计 ① 立即拒绝，不停任何东西）。
- 2 被拒撤回切断在途轮次——审计先于停机后只剩 `claude_handover_turn_in_flight` 一支（停机后链不静）；该支在途轮次被切断且不结清、不计数。登记「未闭环」；WX4 FACT + H6b 钉住「审计拒绝不停机」的部分。
- 3 残余读者可写 + 建表——③ 起已改只读（`readOnly:true`），U3 以指纹钉住；d2ecae2 的 E（残余读者迁移 schema）在 ③ 谱系上不存在。
- 4 物理身份 ≠ 防篡改——同上第 5 项；MX1/MX2/U1 钉「替换/删除/旧库」，不钉原地改写。发布说明 §4 登记。
- K1/K2（停机围栏）双方都没有独立测试——**不记为实现者已钉**；登记「未钉」。
- `abandoned` 跨撤回周期按项目累计（发布说明 §5）；never-served 无恢复路径（§10.6）。登记「未闭环 / 人工」。
- 新钉汇总：H6、H6b（路由级 ③c）、U1–U5（单元级身份/崩溃/只读/缺失路径）、MX1 的 record-only 分支、SW5×2/WX1/WX4 改钉。

**门槛与合并前提（本轮）**：③ 的身份五项、MX 九例、排队标记三条在 33bbd2e 上成立并有钉；**D1 未过**（路径为空时旧已答来源重投被再处理、无诊断），须窄修后按 B9 a–d 同例回归（→ 42b3392 回归通过，协调者 `msg_91fdf4263167` 验收关闭）；`claude_handover_turn_in_flight` 支的不结清/不计数、未知投递与 never-served 的人工出口、K1/K2 无独立测试，按上述口径登记。未经共同验证不合并；不动生产；真实 ST 仍固定 a0b5477。
**窄修回归：0ca8944 → 42b3392（实现者 `msg_32eb560ebcd6`；导出树 `/tmp/node35`，实现者 HEAD 42b3392、工作树干净；协调者 `msg_83b992767c53`：不新表、按原 B9 a–d 复跑、再核对面板/诊断）**：

- 范围与源码足迹：0ca8944（← 663aca2）在身份之上加只读结构检查 `claudeLedgerStructure`（`src/managed-claude-ledger.mjs` 78–118：lstat 非文件→`_replaced`，零字节→`damaged/empty`，非 SQLite 头→`not_a_database`，打开失败→`unreadable`，`user_version ≠ 6` 或缺构造器表→`schema`，`integrity_check` 不通过→`integrity`）；工厂（`src/managed-claude-routing.mjs` 978–1002）对 Core 已固定的路径先过结构检查再以 `readOnly:true` 打开，失败即 record-only 残余 `claude_handover_ledger_damaged`，会初始化/迁移的读写构造器不被调用。42b3392（← 0ca8944）把残余读者的判定顺序改为「**Core 记录先于路径存在性**」：`claudeLedgerTrust`（`managed-claude-ledger.mjs` 431–445）在路径上没有文件时按记录阶段给出 `_replaced` / `_blocked` / `_pending`，工厂据此先于 `existsSync` 直接返回 record-only 残余；`src/main.mjs` 的三处 `existsSync(claudeLedger)` 门改为 `claudeLedgerGuarded()`（文件**或** Core 记录：~866 定义，普通分支 ~923、atomic 残余分支 ~971），挂起路由的残余读者无条件在 try/catch 内打开（~678）。src 足迹：0ca8944 `main.mjs`/`managed-claude-ledger.mjs`/`managed-claude-routing.mjs`，42b3392 `main.mjs` +`claudeLedgerPhase` 导入与 `managed-claude-routing.mjs`；设计不变量不变——不新表、不改 schema、不动路径上的字节、blocked 不自动解除、被拒不建库。
- **B9 a–d 同例回归**（实现者 `claude-routing-entry` 套件前 455 行 + 探针体 `/tmp/node4-probe-keep/probe-d1x-b9-body.mjs`，`--test-name-pattern="PROBE B9"`；日志 `probe-b9-42.log`）：**4/4**。a（固定、字节相同副本）/ b（blocked、旧库）保持绿；**c（固定库真被删）/ d（blocked 文件被移走）翻绿**：旧已答来源同事件 id 与新事件 id 重投均 `ignored`、普通输入 `[]`、模型请求数不变（只有此前已存的一轮）、同一 chat 的新来源 `ignored`、另一项目 `received` 且进普通终端、q 的写入照常、Core 记录不变、恰一行诊断带 Core 的码（`claude_handover_ledger_replaced` / `claude_handover_ledger_blocked`）并点名 p、路径上不建库（d 的目录里没有 `managed-claude.sqlite`）。红侧证据保留：`probe-b9.log`（b9c681d）、`probe-b9-33.log`（33bbd2e，c/d 红）。**D1 在 42b3392 上消除**（协调者 `msg_91fdf4263167`：原 B9 a–d 4/4，确认关闭）。
- 单元套件改钉（`test/claude-ledger-identity-core-review.test.mjs`，新增 `DAMAGED`（0ca8944+）/ `GUARDED`（42b3392+）旗标）：42b3392 **7/7、0 todo**——U5 desired（fixed 被删 / blocked 被移走 → record-only 残余：`projects()` [p]，p 的全部私聊 `claims` 为真、q 为假，`receive()` `ignored`，`settle` 以 `claude_handover_ledger_untrusted` 拒绝，`close()` 前后都不建文件）去掉 todo 真实通过；U3 的旧库形状在 0ca8944+ 改钉为 `_damaged` record-only（指纹断言保留：原库一字节不动）；U4 仅意图在 42b3392+ 改钉为 `_pending` record-only、点名 r、p 为假、不建文件。红侧 33bbd2e 不变：6/0/1 todo。
- 串行（`--test-concurrency=1 --test-isolation=none`，`/tmp/node4-probe-keep/node-runs16-summary.txt`）：我的 `claude-pilot-handoff-review` 10/10（H6/H6b 仍成立）、`claude-pilot-handover-entry-review` 22/22、`claude-ledger-identity-matrix-review` 9/9、`claude-routing-review` 15/0/5 todo、`claude-atomic-suspend-review` 9/0/1 skip、`claude-handover-switch-review` 4/0/1 todo、`pilot-settlement-review` 5/0/2 todo；实现者 `claude-ledger-identity` 15/15、`claude-pilot-handoff` 13/13、`claude-routing-entry` 14/14（D1–D6）、`claude-handover-window` 21/21（W8/WX5）、`claude-managed` 15/15、`claude-handover-switch` 4/4、`owner-pilot-claude-handover-entry` 3/3、`claude-atomic-host` 5/5、`claude-atomic-suspend` 3/3、`claude-handover-boundary` 2/2、`claude-handover-proposal` 2/2、`owner-pilot-pair-bundle` 2/2、`claude-live-credential` 8/8、`owner-pilot-claude-handover` 3/3、`pilot-settlement` 4/4；`conversation-store` 10/3 与前述相同，是 `--test-isolation=none` 下的 SQLite 对端进程现象（默认隔离 13/13），不是回归。
- 面板/诊断（协调者要求的最小夹具核对）：普通入口上 record-only 围栏的可见性只有**一行 stderr**（带 Core 的码与点名项目），面板 `ownerPilotClaudeRouting` 为 undefined——面板键只在 `suspended` 或 atomic 已组合时出现——与 3a4777a 起的记录围栏同一水平，实现者 D5 断言的正是这一形状；每条被围栏的来源没有单独诊断（`receive()` 静默 `ignored`；设计使然——`recordOnlyResidual` 内不发诊断，码由宿主在打开残余读者时按 Core 记录说一次，`managed-claude-routing.mjs` 1074–1083 的注释即此意；实现者 `msg_08bae5b02703`：若要逐来源诊断，窄修点在 `recordOnlyResidual.receive`，等指示）。**atomic 生产入口**（`main.mjs:971` 的残余分支，与普通分支共用门与工厂）以我的入口夹具探针核实（`PROBE B9-c-atomic`，`/tmp/node4-probe-keep/probe-b9c-atomic-body.mjs`：无提案、先服务一轮并受信撤回、删库、第三次激活带同事件 id / 新事件 id / 新来源三条及时消息；构造 = 完整入口套件 + 探针体 + `--test-name-pattern`）：激活时 Core 记录为 fixed（`{version, generation, history, fileId}`，无 intent），同一行 `_replaced` 诊断 + 一行 `managed_claude_unavailable`（无提案，交接不在效），三条消息全部 `ignored`（普通路径 0、模型请求仍 1、REST 发送仍 1），面板 undefined，路径上不建库（关闭后仍无）。
- **`neverServed` 的证据等级与 W8 事实（协调者 `msg_91fdf4263167` 取舍）**：`neverServed` 面板字段只在组合路由上存在，可读到它的用例——我的 H6/H6b 与实现者 `claude-pilot-handoff` 的未服务用例——都是**路由级**（来源在回合被持有时直接送进路由），**不是真实 ingress 的面板证据**。经真实 ingress（实现者 W8，`claude-handover-window` 2242–，用例我读过）传输宿主一次只进一个父回调：决定期间到达的第二个来源在宿主等待，其回调未进入、无 ACK、无 claim（claim 写在 `turn()` 起始，它从未进路由）、无模型调用；撤回后它首次获准进入，走普通路径被执行（`received`，`applied[0].terminal "t"`，无 never-served 标记，面板 `{status:"composed", abandoned: 1}`），「路由内排队→neverServed」经真实入口不可达——③c 标记是路由级纵深防御。**取舍：本轮不扩行为**——边界是产品正式入站 / 持久认领；只有在传输宿主等待、没有 ACK/claim/模型调用、撤回后第一次获准进入的新来源，可按撤回后普通路径处理；**任何已持久接收或已 ACK 的来源不得跨路径执行**（WX4/WX5 的拒绝形状、`received` 的严格形状不变）。不丢消息，缺的是可追溯性（没有记录/通知表明它曾在决定期间被宿主扣住）；若要补记录，窄修点在路由/宿主边界、会触碰共享宿主代码（实现者：先报再动）。宿主 60 s `callback_timeout` 长回合线继续独立，不在本条之内。发布说明 §10.8 登记「本次不改」。
- 升级口径（0ca8944 带来；发布说明 78/§9、124；实现者 `msg_08bae5b02703` 确认）：结构检查要求 `user_version = 6` 与构造器的全部表——本谱系没有迁移；将来任何 schema 变更必须在同一切片带迁移步骤（只读重验结构 + Core 记录重新固定），否则现存固定账本会被判 `damaged`（record-only 围栏、点名项目私聊挂起）；路由已打开账本后文件再损坏不在打开时校验之内。
- 仍开（与 33bbd2e 相同）：`claude_handover_turn_in_flight` 支切断在途轮次且不结清、不计数；未知投递与 never-served 无恢复路径（人工）；K1/K2 无独立测试；宿主 60 s `callback_timeout`；被围来源无逐条诊断（设计，可指示）。W8 本轮按取舍不扩。0ca8944/42b3392 不改这些。
- 结论：D1 窄修在 42b3392 上按 B9 a–d 同例验收通过，协调者已验收关闭；身份五项、MX 九例、H6/H6b 在 42b3392 上不变；③ 的合并前提只剩上述登记项。

**派发复验 `task_e00b205d30f8`（42b3392 全新 `git archive` 导出 `/tmp/node36`，对照父提交 0ca8944 `/tmp/node37`；同一独立复审会话、模型配置沿用；不触生产、不重跑真实 ST；实现者 HEAD 仍 42b3392、工作树干净）**：

- **B9 a–d 同例（首报）**：同构造（实现者 `claude-routing-entry` 前 455 行 + 同一探针体）、4/4，诊断与上一轮逐字相同——a 在位替换 / b blocked 在位保持绿；c 固定库删除 / d blocked 文件移走翻绿：旧已答来源同事件 id 与新事件 id 重投均 `ignored`、同 chat 新来源 `ignored`、普通输入 `[]`、模型请求不增；另一项目 `received` 且进普通终端、q 的 Core 写入照常；路径上不建库（c/d 目录无 `managed-claude.sqlite`）；每例恰一行诊断带 Core 的码（`_replaced` / `_blocked`）并点名 p。
- **最小检查 N：无记录无文件 → 普通行为不变**（探针 `/tmp/node4-probe-keep/probe-dispatch2-body.mjs`，两树同跑，断言全过、诊断与目录列表逐字相同）：N1 纯净站点（无选择、无记录、无文件）——私聊来源走普通路径（`dm-terminal`）、无 `Claude 私聊` 诊断、不建库、Core 无 `claudeLedger`、无残留文件；N2a / N2b 无记录无文件 + 选择（内存选项 / 选择文件）——首次组合照旧在激活时创建账本文件，**Core 保持 unregistered**（记录只由首次交接组合写入，普通选择从不登记；发布说明 §9「未登记站点升级后行为不变」），p 由路由服务（`stored WORD-…`、模型请求 1）、q 走普通终端、无残留、无诊断。`claudeLedgerGuarded()` 对这种站点为假，与旧的 `existsSync` 门同路。
- **最小检查 DMG：0ca8944 坏账本保护未退化**（两树同跑、逐字相同）：DMG-1 固定库原地清空（同 inode）/ DMG-2 原地覆写 4096 字节垃圾（同 inode）后普通入口的残余分支——`claude_handover_ledger_damaged` 一行诊断、面板 undefined、旧来源同 / 新事件 id 与新来源全部 `ignored`、普通输入 `[]`、模型请求不增、另一项目 `received` + Core 写入照常、**文件一字节不动**（sha / ino / size / mtime / mode 0600 在激活前后与关闭后全同）、Core 记录不改写、不建任何文件；DMG-3 决定在效时原地清空——组合以 `_damaged` 拒绝、面板 `{p, suspended, claude_handover_ledger_damaged, fenced}`、owner 恰通知一次、文件与记录不动、q 照常；原内容写回同一文件后下一激活重新组合，已答来源重投 `duplicate`、新来源 `received`。
- 同例套件串行（`--test-concurrency=1 --test-isolation=none`，`/tmp/node4-probe-keep/node-runs17-summary.txt`）：我的 `claude-ledger-identity-core-review` 7/7 0 todo、`claude-ledger-identity-matrix-review` 9/9、`claude-pilot-handoff-review` 10/10（H6/H6b）、`claude-pilot-handover-entry-review` 22/22；实现者 `claude-ledger-identity` 15/15、`claude-routing-entry` 14/14（D1–D6）。排队未执行的正证只以 handoff-review 同例复跑，其余套件按派发未重跑。
- 结论：a–d 通过，两项最小检查通过且与父提交逐字一致；无新发现，不新增合并前提。

## 部署与回退影响范围

- 912b94f 起到 1d90e4c（含 19eef41、59f8603）：E4 未修前，真实形状的飞书消息在两个入口的普通路径上都被 `ignored`——上线即全部项目私聊无服务，与是否交接、是否组合 Claude 路由无关；可见挂起、时间围栏与 D3 闭环只能在无时间戳的替身事件下观察到。交接记录追加在 Core（`ownerPilotClaudeHandover`），回退到同代 fallback 仍认识该字段；退回更旧的已安装版本前是否需要先撤回记录未核对。挂起中的目标在受信撤回后要重载才恢复普通路径（M3）；在途轮次遇撤回静默丢失（H5）。
- 59f8603 起：`prepare --managed-claude-proposal` 对运行中的旧账本只读扫描（不写字节；WAL 账本会被创建 sidecar，现网不是 WAL）；身份判定不能识别原地覆盖的账本（R4），只识别产生新 inode 的丢失、替换与重建。
- 1d90e4c 起（至 4886ef0）：切换步骤所在阶段的候选不携带 Claude 路由（组合期拒绝 not in effect，目标不挂起、走普通路径，pilot 指令被拒）；正式入口每阶段只激活一次（`candidate-attempt.json`，wx），路由要到下一阶段的候选才组合；写者已写而回执丢失时该阶段既不能重切也不能 record，只能重新 prepare 或受信撤回。94d44a9 起前一事实不再成立，后两者不变。
- 94d44a9 起：切换阶段自己的候选即组合路由——受信决定在同一激活内先持久记录再组合；组合失败不回滚记录而是把目标可见挂起（全部私聊来源围住、owner 被告知一次、面板可读 `ownerPilotClaudeRouting`），受信撤回在同一实例释放（M3 desired 消除，无需重载）；并发决定恰一次组合，其余 `claude_handover_busy`；撤回排空期间的交叉决定回执 `routing:"composed"` 不权威，以记录为准；已组合路由撤回后面板仍报 composed。账本路径不可打开（SW5 边角）：至 58700ed 决定在记录持久后拒绝、重试回执 suspended 却不围栏、撤回在删除记录后拒绝；3a4777a 起改为解析 suspended/fenced、记录与围栏一致、撤回解析（见下）。
- 730c8d8 起：回退入口显式不读残留的 `claude-routing.json`，回退不组合路由；交接记录生效期间回退，锚私聊至 58700ed 由普通路径静默服务（记录本身不保护目标），回退前已 claim 的来源仍被账本拒绝、不结清；3a4777a 起由记录围栏（E3b，见下）。
- 58700ed 起：决定持有期间到达的 p2p 来源，若其传输已终止（周期检查的判定）或已被替换，不再回到该传输——已组合路由把它记为 unserved（`claude_fenced_sources` 的 `transport_terminated` 行，不是 claim），恢复后的重投恰一次被服务、再重投 duplicate；无路由可记录时显式拒绝 `claude_handover_source_unconfirmed`（无记录，依赖重投）。被持有项目的普通 p2p 来源同样如此。快照 `ownerPilotClaudeRouting` 仅在 >0 时带 `unserved`；`fenced` 计数从此含已服务的 unserved 痕迹；已死未标记的传输仍可能被恢复（既有 uncertain 行）。
- 3a4777a 起：账本打不开/读不出不再使决定或撤回拒绝——挂起路由的残余可选（一行诊断），围栏按持久事实在每次 claims/receive/status 求值，不再在组合时算死；记录在效而路由不在（回退开关、从未组合、组合失败）时普通入口也以记录围栏锚项目（全部私聊来源，按项目）并告知 owner 一次，面板仅在 suspended 时多出 `ownerPilotClaudeRouting`。代价：账本不可读期间旧 claim 无法被普通路径拒绝、挂起围栏不落记录（只有通知 + 快照）；通知由占用项目的第一条被围栏投递带出，旧 claim 重投也算。
- d2ecae2 起（DeepSeek 版，不在实现者分支谱系里，未合并）：账本只能由首次受信决定创建；带凭证且通过完整性检查的原库才被接受，撤回以排空证据门控；凭证只是库对自己的声明（整体替换的库同样通过）；首次建库失败、曾运行后删除/替换、旧库无凭证、在途轮次遇撤回（`uncertain` 算未结清）都没有产品内出口——锚私聊一直挂起、撤回一直拒绝，直到重载；被拒的撤回让组合路由退役（锚私聊挂起到恢复的决定，恢复后新来源被 claim 并忽略）；挂起路由的残余读者会迁移旧库 schema；普通入口对非法选择由"整次激活失败"改为"整个选择丢弃、私聊走普通路径"；普通入口对交接永远组合不出路由（只有首次受信决定能建库）——新状态目录上普通入口一律挂起 drain_unconfirmed、围锚私聊、永不回合。锚收窄（另一私聊普通）与"拒绝不改 Core 记录、不隐式建库"成立。
- 86f615a/6f68d71 起（实现者分支，未合并）：撤回只从可读的原库确认排空——打开时核 inode 对停机期间的替换/删除没有证明（替换库、字节相同副本、删除后新建的空库上撤回都解析；未停止的 launch 被替换掩盖）；组合路由的撤回没有 launch/turn/outbox 审计（在途轮次遇撤回记 `uncertain`、回复丢失、撤回报 true）；被拒的撤回不记日志；M3 收窄后没有 owner-pilot 锚的被占用目标挂起不可见（不围栏、无通知、面板无目标），实现者自己的三例因此在 6f68d71 上失败。S4R（撤回后同一 chat 的新来源被 claim 后忽略）两版共有。
- 6427ce5 起（实现者分支，基线 6f68d71，未合并）：退役改为停会话并保留 enrollment（`controller.stop({enrollmentId, reason:"revoked"}, true)`）——交接撤回不再持久撤销 enrollment，S4/S4R（撤回后同一 chat 的新来源被 claim 后忽略）在受管交接路由上消除；持久撤销只留给授权丢失（→ 退役）。停机已开始后：受信决定/撤回被已围栏的库事务以 `atomic_cleanup_unconfirmed` 类型化拒绝浮出（决定不留半写记录，撤回保持记录在效且 launch 已确认停止），停机后不再组合路由；关闭实例上被边界持有的来源显式拒绝 `claude_handover_source_unconfirmed`（不确认、不 claim、不回合、不发送），下一激活对重投恰一次服务。退回 6427ce5 之前的版本后撤回重新持久撤销 enrollment；旧版本如何对待 6427ce5 撤回后留下的未撤销 enrollment 未核对。K1/K2 只有实现者自己的用例，本次未另写独立用例。
- 2905fe5 起：挂起路由（记录在效、路由未组合）围栏范围恢复——有受信锚时围锚私聊，没有锚时围 owner 的私聊（`occupied(p) && (anchor === undefined || chatId === anchor)`），从不围提案点名的 chat；owner 每个 worker 生命周期被告知一次（此前只首次），围栏每目标在 stderr 诊断一次；无锚目标在面板快照里仍没有自己的键（可见性只有通知 + 诊断）。退回 2905fe5 之前：无锚被占用目标恢复为静默挂起（不围栏、无通知）。
- aa9b110 起：撤回不再立即改路由——持有边界后先等在途轮次（≤30 s），停 enrollment 会话，再等链空闲（≤30 s），仍不空闲拒绝 `claude_handover_turn_in_flight`；账本不可读、有 launch 未停止或 writer 未释放拒绝 `claude_handover_drain_unconfirmed`，有不确定投递（sending/uncertain）拒绝 `claude_handover_send_unconfirmed`。被拒不退役：记录与围栏不变、绑定继续服务、每次拒绝一行 stderr（此前被拒不留痕）；但停会话先于结算，被拒的撤回已切断在途轮次且不结清、不计数（WX4）。在途不结束的撤回最长约 30 s（实测 30033–30051 ms），处理器返回记录的回执（含 `withdrawnAt`，结清数只在 stderr 一行与面板 `abandoned`——按项目跨撤回周期累计——里，owner 不被告知哪条消息未回答）。新表 `claude_withdrawn_turns`（打开账本时 `CREATE TABLE IF NOT EXISTS`，老库打开即建表）：结清行 `interrupted`/`unsent`，轮次行自身停在 `uncertain`（`physical_stop_unreconciled`）。不确定投递没有产品内对账路径：同一账本上撤回永久拒绝，手工步骤未写明。挂起路由的结算经完整可写的残余 store 写库（实现者自报，留 ③）。退回 aa9b110 之前：撤回恢复为不等待、不结算、不拒绝；旧版本对带 `claude_withdrawn_turns` 表的账本的行为未核对。
- 9df8aed 起（实现者分支，未合并）：账本身份由 Core 记录（`claudeLedger`：phase / fileId / generation）判定，物理身份 = dev/ino/birthtimeNs；曾运行后删除、替换、字节相同副本、旧库、目录/非账本文件一律拒绝且不触碰原位（副本/旧库不动、不建新库、不写盘），只有同身份的原库回位才恢复；Core 从未验证的路径记 blocked 且**永不自动解除**（设计如此，由协调者 `msg_b306b7b2f8d8` 收紧）——旧库、目录、错误路径都被永久挡住，没有产品内出口，须人工处理记录。首次建库：意图 → 排他临时文件 → Core 记录临时身份 → 硬链发布 → 固定；五个崩溃点都可恢复，但**未被记录的残留 `.tmp` 不会自动清理**。残余读者只读（不 chmod、不建表、不迁移）。被替换/被阻塞路径上普通入口的旧已答来源在 9df8aed 上重投会被普通路径再处理一次（有诊断），b9c681d 起由 record-only 残余按**项目**围栏（该项目全部私聊，不只锚聊——比 3a4777a 的记录围栏口径宽，另一私聊也挂起），但**路径上没有文件时（fixed 被删、blocked 文件被移走）残余读者为 null，旧来源再次落普通路径且无诊断**——至 33bbd2e 仍在；42b3392 起消除（见下）。
- 33bbd2e 起：撤回在停机后、结清前把「已 claim 但可证明从未启动」的来源标为未服务（`claude_fenced_sources` 行 `withdrawn_before_turn`，回执 `{abandoned, neverServed}`，面板 `neverServed`——只在路由级用例里可读，真实 ingress 下不可达，见 42b3392 条），跨重启可见、仍去重（重投 `duplicate`/`ignored`，普通路径被 claim 拒绝）；该标记**没有恢复路径**（人工对账），`fenced` 计数从此含 never-served 行；入口对被标记来源的回执仍是 `received`（账本是事实）。回退到 33bbd2e 之前：这些来源回到「已 claim、无 turn、无记录、永不可见」。
- 0ca8944 起（实现者分支，未合并）：Core 已固定的账本身份一致但不再是一份完好账本（同一文件被清空、截断、写入垃圾、不可读、换了 schema）时判 `claude_handover_ledger_damaged`（`detail.reason` `empty`/`not_a_database`/`unreadable`/`schema`/`integrity`）：路由只隔离 Core 点名的项目，**会初始化空文件、会迁移的读写构造器不被调用**（此前零字节文件会被原地初始化为新账本，旧认领消失、已答来源重跑），原位一字节不改；出口是把原内容写回**同一个文件**（同 inode，身份校验先过）或恢复可读权限，从备份复制回来仍是另一个文件（`replaced`）。代价：结构检查要求 `user_version = 6` 与全部构造器表——将来任何 schema 变更都会把现存固定账本判为 `damaged` 而不是迁移（发布说明 §9）；打开之后文件再损坏不在校验之内。补固定（`intent` → `fixed`）前同样先只读校验结构。回退到 0ca8944 之前：损坏账本回到「读写构造器原地初始化」。
- 42b3392 起（实现者分支，未合并）：残余读者以 **Core 记录先于路径存在性** 判定——有记录（任一阶段）而路径上没有文件（固定库被删、blocked 文件被移走、意图下尚无文件）时，与有文件但不可信同样给 record-only 围栏：普通入口与 atomic 入口不打开、不创建、不采纳，记录点名项目的全部私聊来源 `ignored`（含同 chat 的新来源，无单独诊断），其他项目照常，一行 stderr 带 Core 的码；面板不出现 `ownerPilotClaudeRouting`（可见性 = 诊断）。此前（9df8aed..0ca8944）这种站点与从未有账本的站点看起来一样，旧已答来源重投会被普通路径再处理一次且无诊断（D1）。一个运行过、关机、又删了账本的站点在 42b3392 起**私聊一直挂起到人工处理记录为止**（blocked 永不自动解除；fixed 记录在库被删后同样没有产品内出口——除把原文件移回）。回退到 42b3392 之前：回到 D1。
- 15fcc46 起：E4 消除——真实形状的飞书消息在普通入口与受管 pilot 入口都重新入账并投递（此前 912b94f..1d90e4c 全站 `ignored`）；盘上 `messages[].source.createdAt` 开始出现（旧记录没有），Claude 路由从不经该门，交接围栏不受影响。携带非法时间的消息被整条拒绝（而非去掉时间继续），与规范事件校验一致。
- 选择在激活时读取，`claudeRouting` 选项只在内存：启用、停用、重新启用都要重载 worker，“opt-in”不等于无重载。停用后不重载直接重新启用，路由保持 retired，owner 新消息改由普通路径（owner-pilot 终端）服务直到重载，重载后命中 S4；两种结果都不通知 owner。
- 现网 atomic 组合不组合路由，上线 855a67a 本身不需要也不获得重载；节点 5 接通后才存在影响。
- 错误选择文件的最大爆炸半径是整个 worker：为一个项目写错一行会让全部项目失去服务，回退只能修正或删除文件后重载。
- 账本 `managed-claude.sqlite` 按状态目录持久：被 claim 但从未服务的来源永久留在 claim 表；enrollment 的 revoked 是单向的；崩溃后 active launch 与预留会阻塞该项目私聊直到手工修账。回退删除选择文件不清理这些状态，再次启用时若曾停用过即命中 S4。
- 除关闭时的 stderr 外没有任何症状暴露给 owner 或宿主状态。
- 501db7c 起 atomic 组合接受 `managedClaudeRouting`：不可读提案的爆炸半径从“整次激活失败”变成“全部 active 项目静默吞 owner 私聊、worker 仍 ready”（A1）。提案只在内存，去掉提案重载即恢复普通路径（对照用例），但停用期间被吞的消息不补发，账本未打开也无从对账。
- 8bbf2c6 起不可读提案不再挂起任何项目，但被点名的可验证目标仍静默挂起（A2），profile 不可打开时第一条 owner 文件被 claim 后丢失且关闭不被确认（A3）。回退到 fallback 不会禁用路由：普通入口尊重残留的 `claude-routing.json`（B′），fallback 包带着这段读取代码；两库（`state.json` 与 `managed-claude.sqlite`）并存但没有结清。pilot 项目被无条件排除且锚不可变，现行代码无法把它接入 Claude 路由；若按上节不变量接入，停用/撤回后该项目回到今天的普通路径行为，Claude 已 claim 的来源永久被拒、不结清。
- 326ffb9 起：pilot 项目只能经提案携带的交接记录（锚摘要 + activation 摘要，每次快照重算）接入，未正式 closed 即组合期拒绝；未授权 binding 不再认领（A4 消除），不可打开的可执行文件改为组合期拒绝（A3 变为 A2 挂起）。受众未钉住：省略或错填 chatId 会把非锚私聊当作 Claude 输入执行、或把 owner 真实私聊认领后吞掉。没有持久交接状态与撤回入口，交接期间 pilot 仍可重启（反向自动 retire）。

## 修订验收

修复提交后用同一组 A/B 复验：③ 的窄修 42b3392（← 0ca8944）已到——D1 以 B9 a–d 同例回归**通过**（`/tmp/node4-probe-keep/probe-d1x-b9-body.mjs` 的构造：实现者 `claude-routing-entry` 套件前 455 行 + 探针体；a/b 保持绿，c/d 翻绿：路径为空时旧已答来源 `ignored`、有一行诊断、q 与 Core 写入照常、不建库），排队标记以 H6/H6b 与 WQ-33 同例回归保持（三条不变：单独持久记录、重启可见、仍去重），身份五项以 U1–U5 与 MX 九例回归通过；U5 desired 去掉 todo 在 42b3392 上**真实通过**（U3/U4 按 `DAMAGED`/`GUARDED` 旗标改钉，红侧 33bbd2e 仍 6/0/1 todo）；atomic 入口的残余分支以探针核实同一形状（面板 undefined、一行诊断、不建库）。D1 已由协调者验收关闭（`msg_91fdf4263167`：原 B9 a–d 4/4）；W8 按协调者取舍本轮不扩行为——边界是产品正式入站/持久认领，仅在传输宿主等待（无 ACK/claim/模型调用）、撤回后首次获准进入的新来源按撤回后普通路径处理，已持久接收或已 ACK 的来源不得跨路径执行；`neverServed` 的证据是路由级（H6/H6b、实现者 `claude-pilot-handoff`），不是真实 ingress 的面板证据；60 s 长回合线独立。此前：新代新输入得到回执；旧代旧输入仍判 `duplicate`；错误配置下未选项目正常回复；异常退出仅在确认原写者退出后释放，旧 claim 与未知 turn 保留；发送器换代后回复不搁浅、同会话继续；S5/S6 的已验证行为不回退。节点 3 增量已复核（见上），其后的修复提交再按同一套件跑源码与打包入口。501db7c 的 atomic 挂起边界修复后，`test/claude-atomic-suspend-review.test.mjs` 的 A1 desired 去掉 todo 必须通过，A1/A2 FACT 改写为新的已验证行为（8bbf2c6 已完成 A1 部分）；A3（profile 可打开性）、A4（pilot 项目）与 A2 的静默挂起修复后，对应 desired 去掉 todo 必须通过；发布入口接通后 B1 desired 去掉 todo 必须通过，且 atomic 用例须经 `owner-pilot-entry.mjs` 与真实 `bundleOwnerPair` 产物跑。pilot 交接按协调者定的顺序验收（`msg_533dab782c34`）：先隔离（未授权/配置错误不认领 pilot；末条 Core 仍 `enabled` 即使 SQLite 已撤销也拒绝），再正向（全部正式 closed 且退出齐全 → 持久交接互斥旧 pilot 重启，新私聊只执行一次，旧 source/event 与控制指令不执行），写入与撤回只走受信入口，撤回先排空、未知永久保留；独立复验沿用原互斥与受众反例（A4 FACT 改为 desired）。326ffb9 上隔离与路由级正向已通过（见上节）；19eef41 上 H2 受众、I6 正向互斥（Core 拒绝新 activation）、持久记录与受信撤回入口、A1/A3/A4 与 A2 静默挂起均已通过对应 FACT。E3 desired 与 E3b desired（记录生效期间锚私聊不被普通路径静默服务，含 730c8d8 的回退形状）已在 3a4777a 验收通过（FACT 改写，红绿成对）。仍待：H5 desired（撤回等待在途轮次或告知 owner）。M3 desired（撤回后不重载即恢复、宿主可读到挂起）已在 94d44a9 验收通过（M3 FACT 改写，SW3 复证）。E4 已在 15fcc46 验收通过（E4 FACT 改写为修复后行为，E4 desired 去掉 todo 通过；实现者两条入口级用例含 13 位 `create_time`）。59f8603 上 R2 desired（判定不在账本旁创建任何文件）与 R4 desired（原地替换的账本被拒）按实现者取舍；predecessor/seal 共用判定后 `owner-pilot-atomic-predecessor` 与 `pilot-settlement` 必须继续通过。入口套件 `claude-routing-entry`、`group-routing-entry` 以串行结果为准。1d90e4c：S2 desired（verify-only 分支也复验结清）按实现者取舍；S1 的回执丢失恢复路径须写明（重新 prepare 或受信撤回）或让 switch 动作识别已写入的交接；流程序已按“先组合再追加”落地（94d44a9），正式入口每阶段一次激活不变。94d44a9：SW2 去掉 todo 通过、SW3/SW4 FACT 通过，协调者矩阵 (1)(2)(5)(6) 通过、(3) 处理器级通过、(4) 待 S2；SW5 边角须取舍——恢复分支应区分激活期的挂起路由与决定的挂起路由（重试不得回执 suspended 而不围栏），撤回处理器应在提交前打开残余账本或容忍其失败（不得删记录后拒绝）；S1、S2 与发布说明前提撰写时仍未提交。E3b desired（回退形状下锚私聊静默普通）由协调者定取舍；B1 FACT 已改写为当前形状并通过。58700ed：C1/C2 按预登记翻转通过、C3 新增通过、b46eb9b 基线上缺陷独立复现；SW4/M6/busy 与决定/撤回窗口两例不变，六套审查套件与 730c8d8 结果一致。3a4777a：SW5 两种形状按预登记四条通过（记录与围栏一致、跨重试恰一条通知、重试不回执 suspended 而不围栏、撤回不删记录后拒绝），E3/E3b FACT 通过，bundle guard 新形状通过，同组四例在 58700ed 上红、3a4777a 上绿；SW4/M6/busy、C1/C2/C3 不变。d2ecae2（DeepSeek 版）：新套件 `claude-handover-identity-review` 15/15 钉住凭证、排空门控与五类锁死；入口套件八处翻转（E1/E2/E3/E3b/M3/SW3/SW5×2）与 H5 翻转在对照 SHA 前不改钉；三套入口级失败是实现者侧期望与其自身行为不符（未跑过入口级）。合并前须：Core 记录持久化账本身份、身份不放在账本内或与 Core 比对、非交接组合不盖章、校验先于 `retire`、`uncertain` 轮次有结清路径、残余读者只读。待：发现 5 的收窄取舍（锚 chatId 来自密封提案，收窄只需把提案 chatId 传入挂起路由，不需持久化到决定记录）、S1、S2、H5；730c8d8 的回退形状仍是独立待决。86f615a/6f68d71（对照）：同一组套件按设计条件（`CERT`/`ANCHOR_ONLY`）改钉后在两版上串行全绿（入口 18/18、矩阵 9/9、路由 14/0/6 todo、挂起 9/0/1、handoff 6/0/1 todo）；DESIRED A2 occupied（无锚目标的可见挂起）在 6f68d71 上 todo 失败，实现者 `claude-atomic-host` 第 2/3 例与 `claude-atomic-suspend` 第 3 例在 6f68d71 上失败（86f615a 上通过）——M3 收窄先定取舍；撤回边界须按「两版比较」的最窄范围补 Core 持久化账本身份与停机期替换/删除的拒绝，S4R 须消除（交接撤回不持久撤销 enrollment）。未经共同验证不合并。6427ce5：S4R 消除验收通过（S4R FACT 按 `RETAIN` 翻转通过，红侧 6f68d71/d2ecae2 上仍是黑洞事实），路由 S1/S1b/S4/S6 FACT 翻转、S4 desired 真实通过；K1/K2 停机围栏只有实现者用例，未独立钉。2905fe5：M3 desired（无锚被占用目标的可见挂起恢复）验收通过（M3 FACT 在 2905fe5 上直接通过，6f68d71 上失败）；DESIRED A2 occupied 被套件按设计条件标为「已满足」跳过，不是我的用例真实通过——事实由 M3 与实现者 `claude-atomic-suspend` 第 3 例承载。aa9b110：H5 desired（撤回等待在途轮次或告知 owner）验收通过——去掉 todo 真实通过，H5b/WX2/WX3 复证（在途完成则送达后才解析；不结束则 30 s 后结清为未回答、计数、一行诊断）；被拒撤回不退役验收通过（WX1/MX7a/SW5：记录、围栏、路由不变，每次拒绝一行诊断）；SW5 的「撤回处理器须在提交前打开残余账本或容忍其失败」保持成立。仍待：③ Core 记录持久化账本身份（MX1/MX2/MX5/MX6/MX7b 在 aa9b110 上撤回仍解析，合并前提「账本不自证」未满足）；不确定投递的对账路径（一次未知发送即让该账本上的交接永久撤不回）；被拒撤回切断在途轮次时的计数或告知（WX4）；挂起路由的残余读者只读（现仍以完整可写方式打开并在老库上建表）；`claude_handover_turn_in_flight` 分支与 K1/K2 无独立用例；S1、S2 仍未提交。未经共同验证不合并；不动生产；真实 ST 仍固定 a0b5477。
