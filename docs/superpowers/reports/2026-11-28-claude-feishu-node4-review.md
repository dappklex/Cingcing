# Claude 飞书私聊路由节点 4 独立审查

## 范围与方法

审查 `e48c249..855a67a`（`56e94e6` 接入托管私聊路由，`855a67a` 经产品入口证明）。所有用例走真实 `activatePlugin` 入口（源码与 `CINGCING_CLAUDE_TEST_ENTRY=dist/cingcing/main.mjs` 打包入口各跑一遍），使用本机 Claude Code 2.1.81、回环模型夹具与飞书 SDK 替身，不触真实模型、飞书或生产写入。反例套件 `test/claude-routing-review.test.mjs` 与夹具 `test/fixtures/claude-crash-worker.mjs` 已提交为 `0b6ee44`，`11b8663`/`57e720a` 补上断线（S5）与带 in-flight 轮次停用（S6）两条已验证行为，S7 一并加入发送器换代反例。共 21 个用例：14 个 `REVIEW-FACT` 通过，其中 8 个（S1、S1b、S2、S3、S4、S7、错误选择、B1）通过即缺陷已复现，6 个（owner/会话绑定与跨项目、回执丢失、S5、S6 及其对照、S7 对照）记录正确或良性行为、修复后必须继续通过；7 个 todo 的 `desired` 用例写明上线期望，去掉 todo 标志后必须通过。`test/claude-atomic-suspend-review.test.mjs`（`620c314`）用真实 `createAtomicPlugin` 加隔离飞书替身另加 4 个用例，钉住 501db7c 的 atomic 挂起边界（见“501db7c 增量”）。

复跑：`node --test --test-force-exit test/claude-routing-review.test.mjs` 与 `node --test --test-force-exit test/claude-atomic-suspend-review.test.mjs`。基线：既有回归 703/703，入口用例 3/3（源码与打包），`claude-managed` 9/9，打包通过。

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

## 部署与回退影响范围

- 选择在激活时读取，`claudeRouting` 选项只在内存：启用、停用、重新启用都要重载 worker，“opt-in”不等于无重载。停用后不重载直接重新启用，路由保持 retired，owner 新消息改由普通路径（owner-pilot 终端）服务直到重载，重载后命中 S4；两种结果都不通知 owner。
- 现网 atomic 组合不组合路由，上线 855a67a 本身不需要也不获得重载；节点 5 接通后才存在影响。
- 错误选择文件的最大爆炸半径是整个 worker：为一个项目写错一行会让全部项目失去服务，回退只能修正或删除文件后重载。
- 账本 `managed-claude.sqlite` 按状态目录持久：被 claim 但从未服务的来源永久留在 claim 表；enrollment 的 revoked 是单向的；崩溃后 active launch 与预留会阻塞该项目私聊直到手工修账。回退删除选择文件不清理这些状态，再次启用时若曾停用过即命中 S4。
- 除关闭时的 stderr 外没有任何症状暴露给 owner 或宿主状态。
- 501db7c 起 atomic 组合接受 `managedClaudeRouting`：不可读提案的爆炸半径从“整次激活失败”变成“全部 active 项目静默吞 owner 私聊、worker 仍 ready”（A1）。提案只在内存，去掉提案重载即恢复普通路径（对照用例），但停用期间被吞的消息不补发，账本未打开也无从对账。

## 修订验收

修复提交后用同一组 A/B 复验：新代新输入得到回执；旧代旧输入仍判 `duplicate`；错误配置下未选项目正常回复；异常退出仅在确认原写者退出后释放，旧 claim 与未知 turn 保留；发送器换代后回复不搁浅、同会话继续；S5/S6 的已验证行为不回退。节点 3 增量已复核（见上），其后的修复提交再按同一套件跑源码与打包入口。501db7c 的 atomic 挂起边界修复后，`test/claude-atomic-suspend-review.test.mjs` 的 A1 desired 去掉 todo 必须通过，A1/A2 FACT 改写为新的已验证行为；发布入口接通后 B1 desired 去掉 todo 必须通过，且 atomic 用例须经 `owner-pilot-entry.mjs` 与真实 `bundleOwnerPair` 产物跑。
