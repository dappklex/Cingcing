# 1.4.280 回退复审：同库身份、旧 claim、回执保留与坏账本拒绝

## 范围与口径

本复审独立于整合线与发布线，工作树 `shuli/r280-rollback-review`，基线暂定 b9c681d、e534929 与 r13 旧发布的只读回执。问题是：迁移 → 退出 → 回退 → 普通入口重开，是否保留同一物理库身份、旧 claim、已送达与结果不明的回执；账本路径被替换或不可读时是否拒绝；不相关项目是否继续；生产原状态是否不写。

只改复验用例与报告。产品、发布工具、生产未动；未发真实消息；未跑真实模型（真实 Claude Code 2.1.81 CLI 只打回环模型替身）；未重复 ST。

各树都是 `git archive` 的隔离副本加真实 `node_modules` 副本，位于 `/tmp/r280rr/<树>`：

| 树 | 内容 | 用途 |
| --- | --- | --- |
| 33bbd2e | b9c681d + 1 提交（打包回退入口） | 基线 G2 |
| b69d47a / a95fa1a | 发布线（窄修之前的产品） | 发布层 B、普通入口 dist 的旧产品 |
| 0ca8944 | 产品线（窄修首版：坏账本只读即拒，不开读写构造器） | A′ 同 inode 反例、普通入口 dist |
| c09668c | 整合线合入 0ca8944 | 普通入口 dist、A′ R3 |
| ca90e31 | c09668c + 42b3392（Core 先读记录再看路径） | 整合中间树 |
| 82014e8 | ca90e31 + 4bdcfa3 + 82014e8（发布器补丁） | 发布器补丁复审 |
| 2909659 | ca90e31 + 4bdcfa3 + 82014e8 + 33b1a4c + 00ae79a + 合并 | 最终整合树 |

三层分开记，不互相替代：

- A′，产品入口进程内：被测树 `src/` 直接经 `createAtomicPlugin` 装配，无 loader、无打包。
- B，发布入口作进程：被测树自己的 `scripts/release/owner-pilot-fallback.mjs` 按 `bundleOwnerPair` 同选项打包，替身只有 `assertHost` 与 loader 路径，其余 guard 全真；真实上下文 worker 打开 Core 的账本。
- C，真实已安装 loader：Orca Helper 1.4.280（Electron 45.4.1 / Node 24.22.3，`ELECTRON_RUN_AS_NODE=1`）跑真实 `plugin-host-entry.js`（sha256 3d2b34dc…，asar d3176585…）。实验室 HOME 从夹具站点复制，seatbelt 是夹具自己套的（外连拒、回环放行、`/bin/ps` 一个 literal 放行）。入口下没有真实入站，量的是激活本身：worker 就绪还是 fatal、面板、锁、账本字节、Context 子进程、TCP 端点、遗留进程。C 分两种制品：`scripts/build.mjs` 打包的普通 dist，与 `bundleOwnerPair` 打包的成对回退入口（无替身）。

门槛按协调者口径：G1 = 应用未按范围停用；G2 = 坏账本触发整站失败 / 静默初始化。完整合法结构的原地改写是已知信任边界，不在本复审内。

## 结论

| 项 | 结果 | 依据 |
| --- | --- | --- |
| G2 基线（33bbd2e） | 两形态都在 | 带残留选择文件：不可读 / 非库 → 整站失败；原地清空 → 静默初始化并重跑已答来源 |
| G2 发布层入口 | 通过 | 坏账本在 activatePlugin 之前拒绝，无锁、文件未写未初始化、无项目被服务（B R3 十拒绝，C 成对四拒绝） |
| G2 普通入口 dist | 整合树起不再出现；产品边界不记为通过 | ca90e31 / 2909659 的 dist 原地坏文件 → 就绪 + `claude_handover_ledger_damaged`，字节不变；b69d47a / a95fa1a 的 dist 仍两形态 |
| G1 R1 / scope | 通过 | 目标不重新组装，锚私聊围栏、一次 owner 通知；范围外选择文件激活前拒绝 |
| G1 R2（选择文件多点名另一项目） | 基线反例，33b1a4c 关闭 | b69d47a / a95fa1a 上目标锚私聊走普通路径；2909659 上按原例复验与 R1 同形态 |
| G1 R3 跨项目（普通入口） | 四条红例，按裁定保留 | 账本缺失 / 被字节相同副本替换时，另一项目 q 的已答来源又走普通路径 |
| r13 回退包重跑 | 红例 | 772e40f 普通入口把候选已答复的旧 Claude 来源当普通消息服务；旧包不可作回退 |
| 82014e8 发布器补丁 | 两处反例已交整合者 | 跨阶段补回执；对账保留对照只比 5/24 张表 |
| 首站 | 截至 2026-11-28 19:37 的只读读取，没有任何 Claude 绑定，即不存在 q | 发布时须由 prepare/verify 再证 |

## 基线 G2（33bbd2e，打包回退入口）

四次有效运行形态一致（`/tmp/r280rr/layerB-33bbd2e-g2-run{6,8,9,10}.txt`）。

- 带残留选择文件：不可读 → 整站失败（"unable to open database file"）；非库 → 整站失败（"file is not a database"）。两例坏文件未写、无项目被服务。原地清空 → 静默初始化（同 inode，0 → 331776 字节、81 页），已答来源 om_s1 又跑了一轮 Claude（3 次模型请求，回复 "stored WORD-s1"）。
- 不带选择文件：三例都只围栏锚私聊（`claude_handover_without_route`，一次 owner 通知），坏文件未写，已答来源未重跑（0 次模型请求）；锚项目的另一私聊与另一项目走普通路径。
- 非库文件（原账本同大小、整文件写成 0x5a，331776 字节）被原地改写过两次：run5 在带选择文件的那次（整站失败之后，sha 5244591c… → 0b1439f7…，mtime +205 ms）、run6 在不带选择文件的那次（sha → 4fba15d1…，mtime +12 s）；两次都同 inode、同大小，路径旁没有 SQLite 旁件（运行前后都是 []）。run8 / 9 / 10 两种形态各一次都记为“未写”（`layerB-run5.txt`、`layerB-33bbd2e-g2-run{6,8,9,10}.txt`）。写者未定位。run7 不计入：当时改写检测给出的后指纹是 undefined（大小 undefined、mtime +NaN ms），六例都被记成“已写”，属测量无效；它留下的副本目录在系统临时目录下，已随临时目录清除，无法回查（`layerB-33bbd2e-g2-run7.txt`）。

e534929 自己的成对回退入口套件（`test/claude-paired-fallback-entry.test.mjs` 原样）在 33bbd2e 上 4/4（`/tmp/r280rr/layerB-e534929-on-33bbd2e.txt`），其中两条是它钉住的基线缺口：Claude 账本不在回退入口任何 guard 的哈希范围内，移走之后已建立的回退入口照常重开，把已认领的来源 om_rb1 当普通消息投递；残留的 claude-routing.json 点名被回退的目标，会在正式回退入口上为它重新组装 Claude 路由。另两条是入口的既有拒绝（备份不匹配、旧写者仍在、凭据日志未结、外来 loader）与已建立回退入口重开双库站点时保留每一行 Claude 记录、拒旧 claim、不重发结果不明回执。

## 发布层 B

b69d47a / a95fa1a（窄修之前）：run2 各 4/5，第五例败在夹具自己的还原比对（拿合格运行之前的字节比，而合格运行会合法加行）；修正比对基准后单跑 1/1（`layerB-b69d47a-run{2,4}.txt`、`layerB-a95fa1a-run2.txt`）。前两份 b69d47a 日志的用例名还带着当时的默认标签 “B (a95fa1a)”；树以日志栈里的路径 `/private/tmp/r280rr/b69d47a/test/` 为准。

- R1，选择文件只点名目标 / 无选择文件：目标不被重新组装，锚私聊按记录围栏（handover 在效，一次 owner 通知 `claude_handover_without_route`），两项目旧 claim 全拒，锚项目的另一私聊与另一项目走普通路径，0 次 Claude 回合，账本行保持。
- R2，选择文件点名目标与另一项目 q 的自有路由（prepare 时归属）：只有 q 的路由组装（q 的新来源跑 1 个 Claude 回合），q 的旧 claim 仍拒，候选回执保持 sent / uncertain / sent，账本只增行。目标的 fresh 来源走了普通路径：锚私聊发到终端、另一私聊也发了、notices []。这是 G1 的反例：R1 之下锚私聊被围栏，多点名一个项目之后反而不围栏。
- scope，选择文件点名 prepare 未归属的项目："Fallback Claude selection is not attributable to the staged scope"，激活前拒绝，无锁、无写、无 CLI 调用，两项目都不服务。
- R3 既有库（prepare 记了库）：移走 / 字节相同副本 → "Fallback Claude ledger identity changed"；不可读 / 非库 → "…cannot be read as a database"；原地清空 → "…structure is not this route's ledger"。五例都在 activatePlugin 之前拒绝，无锁，文件未被写也未被初始化，无项目被服务，受保护来源未重跑。
- R3 候选新建库（prepare 未记库，封存证据限定候选的）：带证据的完整库 → 激活，另一路由单独组装；无证据的文件 / 字节相同副本 → "…lacks qualified evidence"；证据不点名文件 → "Claude ledger evidence names no file"；库没了而 Core 仍记录 → "…is gone while Core still records it"；原地清空 → "…structure is not this route's ledger"。拒绝各例无锁、文件未动、无项目被服务。

2909659（33b1a4c 之后）按原例复验：五例 5/5（`layerB-2909659-run3.txt`）。R1、scope、R3 两个形态的拒绝理由与形态不变。R2 现在与 R1 同形态：目标不被重新组装，目标锚私聊的新来源围栏（未发到终端），恰一次 owner 通知，目标非锚私聊普通路径；q 的新来源跑 1 个 Claude 回合，旧 claim 全拒，回执保持，账本只增行。同一测试文件在 b69d47a（无 `composeManagedClaudeRouting` 标记）上仍只记录不断言，复跑 1/1，锚私聊普通、notices []（`layerB-b69d47a-r2-run5.txt`、`layerB-2909659-r2-run4.txt`）。

复验用例自己的两处期望被 33b1a4c 过时了：R3 候选新建库的“组合路由不发围栏通知”与 C 成对两项目例的“面板 null”，都改为按标记断言目标锚围栏。2909659 上的 run1（4/5、0/1）败在这两处，改后 5/5、7/7。

## A′：产品入口进程内

0ca8944：七种坏路径 × 两种回退形态 14/14（`layerA-0ca8944-run3.txt`）。旧来源在首次重投时被拒、新来源不进模型、另一项目服务、路径不写；原地损坏的把原字节放回同 inode 后恢复，已答来源仍是 duplicate。同 inode 坏件四例（不可读 / 原地清空 / 非库 / 原地截断）在两形态下都不开读者、按记录围栏 p 的全部私聊（另一私聊也 ignored）；路径移走一例无记录可依，另一私聊走普通路径。挂起态的诊断仍写“锚私聊已围栏”，比实际围栏范围窄（不阻断）。首轮（`layerA-0ca8944-run1.txt`，6/14）的 8 条红是本用例把另一私聊记成普通，已按记录围栏口径改正。

ca90e31 与 2909659：各 18/23（`layerA-ca90e31-run2.txt`、`layerA-2909659-run1.txt`）。绿的是两形态的“绿”例、(b) 两例（账本完好、选择文件点名锚项目与另一项目路由）与七种坏路径 × 两形态。42b3392 起 Core 先读记录再看路径，“库缺失”时锚项目的另一私聊也被围栏（ignored），此前只有锚私聊；该变体的期望按树检测。

红 5：

- r13 验收 1。候选普通入口持久化 → 退出 → r13（772e40f）普通入口重开并写 Core → 退出 → 候选重开。候选重开后同库身份、旧 claim、已送达与结果不明回执都保留，om_r1 / om_r2 重投都是 ignored，0 次新终端发送、0 次模型请求。红在 r13 那一段：r13 把候选已答复的 om_r1（另一 event id）当普通消息发到终端并记成 Core 的新入站消息；om_r2（结果不明）在 r13 下又跑了一轮。r13 不读 Claude 账本，旧去重被绕过。
- R3 跨项目 (a)+(b) 4。选择文件点名锚项目 p 与另一项目 q 的自有路由，账本缺失 / 被字节相同副本替换，两种回退形态。b69d47a、0ca8944、c09668c、ca90e31、2909659 形态相同（`layerA-{b69d47a,0ca8944,c09668c}-ab.txt` 各 4/4 红）。p 的旧来源与新来源都 ignored，面板 {p, suspended, fenced:true}，0 次模型请求；q 的已答来源 om_q1 status "received"，普通路径 2 条终端输入——库丢失之后又服务了一次。组合形态的诊断写“仅隔离提案中归属可验证的项目 p, q”，而 q 的来源走了普通路径，日志与行为不一致。

这一形态在基线 33bbd2e 上已经存在，不是窄修引入的：`/tmp/r280rr/full-run-33bbd2e.txt`（A′ 早期版本，21 例 17 过 4 败）把四例记为 BOUNDARY 而不断言，形态相同（q 的 om_q1 又走普通路径 2 条终端输入、status received；p 的来源 ignored）。同次运行里组合形态的不可读 / 原地清空 / 非库三例败在 G2 的产品入口形态：整站失败（"unable to open database file" / "file is not a database"）或静默初始化并重跑锚私聊的已答来源（3 次模型请求）；E3b 形态七种坏路径全过。

协调者裁定：q 的旧来源依赖同库，绝不接受重跑；四条红例保留；首站仅在 prepare/verify 证实不存在其他历史或活动 Claude 绑定、且正式 fallback 缺失 / 失配先拒绝的情况下继续预演；若有 q 无可证保护则拒该站点发布。这不是对普通入口 q 红证的关闭，也不是对其他项目的全局限制。

## C：真实已安装 loader

普通入口 dist（`layerC-run7.txt`，21 例 = 7 例 × 3 个 dist，93.7 s；`layerC-2909659-run1.txt` 7 例）：

| 账本路径上的文件 | dist-ca90e31 / dist-2909659 | dist-b69d47a / dist-a95fa1a |
| --- | --- | --- |
| 完整库 | 就绪，面板 null，页 1 变 | 同 |
| 原地清空（0 字节） | 就绪，`claude_handover_ledger_damaged`，字节不变 | 就绪但被采用并初始化（0 → 331776 字节，页 1..81） |
| 不可读（mode 000） | 就绪，damaged，mode / mtime / inode 不变 | 整站 fatal "unable to open database file"，exit 1，文件未动 |
| 非库（8 KiB 杂字节） | 就绪，damaged，字节不变 | 整站 fatal "file is not a database"，exit 1，文件未动 |
| 库移走 | 就绪，`claude_handover_ledger_replaced`，路径保持不存在 | 就绪，replaced |
| 原地清空，无选择文件 | 就绪，`claude_handover_without_route`，字节不变 | 同 |
| 完整库，无选择文件 | 就绪，without_route，字节不变 | 同 |

21 例：就绪的 worker 每例 1–3 个 TCP 端点，全部 127.0.0.1；整站 fatal 的 4 例 0 端点；遗留进程 0；向宿主只问 statusBar.update 与 secrets.get；0 次 CLI、0 条 applied、0 次模型请求。

0ca8944 的 dist（产品线窄修首版，不在任何整合树里）在真实 loader 下与 ca90e31 同形态（`layerC-run1.txt`，6 例，与 dist-a95fa1a 同批）：全部就绪、exit 0；原地清空 / 不可读 / 非库 → `claude_handover_ledger_damaged`，移走 → `claude_handover_ledger_replaced`，无选择文件的原地清空 → `claude_handover_without_route`，完整库 → 面板 null；坏文件的身份 / 大小 / mode / sha 前后一致。这一批的记录里“遗留进程 2”是早期夹具在子进程退出前采的样，之后的 run4–7 都是 0，事后复查也没有残留进程。c09668c 的 dist（整合线合入 0ca8944 的那一版）同形态 7/7，含“完整库、无选择文件”一例（`layerC-run4.txt`）；同一批里带窄修之前产品的 dist-b69d47a / dist-a95fa1a 仍是整站 fatal（不可读 / 非库，exit 1）与被采用初始化（原地清空，面板 null、0 → 331776 字节）。

成对回退入口（ca90e31 与 2909659 各自的 `bundleOwnerPair`，无替身；`layerC-pair-run7.txt`、`layerC-pair-2909659-run2.txt` 各 7/7）：

- 拒绝 4 例（原地清空 / 不可读 / 非库 / 移走）：不就绪，loader fatal，exit 1；无 worker.lock；文件未被写；Core 的 Claude 记录不变；无 fallback-established.json；未向宿主问任何东西；0 次 CLI / 发送 / 模型请求；0 端点；无遗留进程。拒绝点 verifyClaudeLedgerFile ← assertFallbackClaudeLedger ← rollbackClaudeRouting ← activate："Fallback Claude ledger structure is not this route's ledger"、"…cannot be read as a database"（两例）、"Fallback Claude ledger identity changed"。
- 就绪 3 例：只点名目标 / 无选择文件（在已建立的回退上再激活）→ startup complete，worker.lock 由载入的 Main 持有并释放，1 个 Context 子进程，exit 0，面板 {p, suspended, claude_handover_without_route, fenced:true}，账本字节不变，端点 2 个。点名两个项目 → 面板同上（33b1a4c 的锚围栏立在保留路由旁；ca90e31 上为 null）、账本 sha 变（页 1，路由组装，q 的写者打开）、端点 3 个。

观察，不改结论：

- “路径未被写”只对挂起 / 只读的形态成立。路由一旦组装，写者打开会重盖章 1 的 4 个头部字节（偏移 28/96/99/100，同 inode、行级内容不变）。留存的 c09668c 完整库前后副本逐字节比对也恰是这 4 处（`/tmp/r280rr/kept-c/`）：变更计数 0x32 → 0x33、version-valid-for 随之同步、写者 SQLite 版本号 3051002 → 3054001——即最后一次写者是载入的产品自己的 SQLite 3.54.1，不是夹具建库用的 3.51.2。手册应写清，免得把字节变化误读成账本被改。
- b69d47a / a95fa1a 的 dist 带的是窄修之前的产品：普通入口下 G2 两种形态都还在。发布层入口在 activatePlugin 之前就拒了这些坏文件，所以经回退入口到不了这个形态；经普通入口重开则会到。
- 早先一条回报里“外连 EPERM 的配置下 TCP 端点全程为 0”不成立：当时夹具的采样器在 macOS 上每次抛错被吞（ps 没有 `--ppid`）。改为 `pgrep -P` 递归 + `lsof` 并用回环插件验证采得到后重跑，得到上表的端点数。这是采样记录，不是外连的证明；外连的证明仍是同一配置下 connect 1.1.1.1:443 → EPERM。
- 被拒的 `/bin/ps` 调用方是实际的 1.4.280 插件 worker，guard 在 `scripts/release/owner-pilot-site.mjs:46` 的 `originalProcess`（assertHost 内）；沙箱是夹具自己套的，不是实宿主的策略。

## 82014e8 发布器补丁复审

隔离树 82014e8，只读代码、复跑样本、四个只读探针（`/tmp/r280rr/probe-82014e8-{retention,reissue,null,tables}.mjs`、`/tmp/r280rr/pub82014e8-*.txt`）。样本：三个改动文件 15/15（switch-receipt 2、switch 4、ledger-retention 9）；发布器夹具 `scripts/fixtures/verify-owner-pilot-atomic-cutover.mjs` 0/2，与补丁前相同，停在 assertHost 的 "Orca host/build changed since staging"，不计入证据。claude-handover-proposal 的两例不在 82014e8 上单独跑过；它们在 2909659 的样本 17/17 里（`pub2909659-samples.txt`）。

- 补回执，反例：同摘要但别阶段的决定会被当作本 stage 的回执补写。A、B 两个 stage 在决定前各自派生候选（同锚、同激活史 → 摘要相同）；A 的运行让写者决定；B 跑 switch：`claudeHandoverSwitchRefusal` → null，`claudeHandoverSwitchEntry` → {entry: A 的条目, decided:false, reissued:true}（decide 未被调用），回执检查与 `pilotStartCurrent` 都接受。Core 的条目和步骤的任何输入都不带“是哪个 stage 的哪次运行决定的”。产品上等价，证据链上不是“本 stage 取得的决定”。2909659 上的 switch-receipt 2/2 是补丁自己的样本，不覆盖这一形态。
- seal / seal-rollback：读码无反例。两点观察：拷贝副本之后才 `checkQuiescentHost`，之后只复核 Core 的文件哈希与旁件，Claude 账本没有同样的复核；补丁前已封存的 stage（handoff.json 无 claudeLedger 键）在 reconcile 处拒 "Sealed handoff carries no Claude ledger record"，需重新 prepare。
- reconcile 保留对照，反例：Claude 账本 24 张表，`retainedTables` 只比 5 张。用 C 线实验室的真实账本封存为基线后逐例改：删除 2 条 sent 的 `managed_deliveries` 行 → 通过；sent 改 uncertain → 通过；sent 的 external_message_id 改写 → 通过；uncertain 伪造成 sent → 通过；`managed_turns` 的 completed 改 failed → 通过；整表删除 → 拒，但拒在 `verifyClaudeLedgerFile` 的 foreign_key_check，不是保留对照；覆盖表的删行 / 改行正常拒；封存时为 NULL 的列在现网填上值不被比（`claude_withdrawn_turns.source_key`，NULL → 'om_source' 通过）。

两处反例已由协调者交整合者修；修订后的 SHA 到了再复审。2909659 上发布器样本 17/17、上游 `claude-route-composition` 2/2；整合树自带的配对套件 `test/claude-paired-fallback-entry.test.mjs`（经 33b1a4c 修订的 8 例版）在 2909659 上 7 过 / 1 跳过（`CINGCING_OLD_ORDINARY_ROOT` 未设）/ 0 败。我方的基线套件 `test/claude-r280-rollback-review-fallback-entry.test.mjs`（为 33bbd2e 写的 6 例）此前在 ca90e31 上 0/6，是夹具与入口不匹配（四例停在 "Fallback Claude ledger was never staged"，一例 G2 正则，R3 例败在前提），不作产品证据。

## 首站已证事实与适用范围

只读读取，两次：

- 真实 loader 预演的 prepare 记录 `loader-rehearsal-280/site.json`（2026-11-28 17:20:11；source 276d038 / base f1b361d；stateDir `/Users/shuli/.local/share/cingcing`；sqliteId 16777234/20003217/…；projectId e8bb718d-…；activeProjects 9、connectedAtPrepare 7；audit 18/18）：`claudeLedgerId` = null；记录里没有 claudeRoutingSelection 字段。
- 生产 stateDir 的 `ls` 与 `state.json` 解析（2026-11-28 19:37:05 CST；state.json 9242998 字节）：没有 claude-routing.json、managed-claude.sqlite、fallback-established.json；state.json 顶层没有任何含 claude 的键（claudeLedger 无、ownerPilotClaudeHandover 无）；managedRuntimeRoutes v1 共 6 条 activation，targetId 全是 owner，channelId 全是 owner-pilot（5 条 closed/blocked，1 条 enabled/enabled）；projects 9、messages 942。
- 这 6 条的 activationId 里 5 条带创建时间：11-26 08:06:35、11-26 18:00:50、11-27 10:06:41、11-27 10:58:24、11-27 23:10:40 CST，全部早于 17:20 的预演；首条（52cd5240-…）不带时间。它们都是 owner pilot 的 Codex 路由（contractVersion owner-readonly-v1、profileId owner-current-subscription、projectId e8bb718d-…）：approval e9b86a3d-… 的 4 条与其后继 / 续办都 blocked/closed；approval 20b76786-… 的首条 blocked/closed，其 login-renewal-1（successor.1795792240634.…，enrollmentId 6b65bc90-…）是 enabled/enabled，创建于 11-27 23:10:40，且是 activations 的链尾（at(-1)）。6 条的 scope.projectId 全是锚项目 e8bb718d-…，actorId 与 agentId 相同（owner），各恰 1 条来源，state 都是 admitted、各带 dispatchId；每条的 channelId 都等于 "owner-pilot:" + 自己的 approvalId。approvalId 依次是 owner-pilot-e9b86a3d-…（试点批准，不带后缀）、其 -successor-1、其 -login-renewal-1、其 -login-renewal-2、独立批准 owner-pilot-20b76786-…（不带后缀）、其 -login-renewal-1；整合线按 contract.mjs:126 把它读作一条链的 0–5 层（0 试点、1 successor-1、2/3 login-renewal-1/2、4 独立批准、5 其 login-renewal-1），链尾 enabled 的频道是 owner-pilot:owner-pilot-20b76786-…-login-renewal-1。预演那条线早期记的是“一条已 blocked/closed”，归档的 prepared.json / site.json 不带 activation 计数，以这次的完整列表为准。

含义：截至这两次读取，首站没有任何 Claude 绑定——无账本、无选择文件、无 handover 记录、无非 owner-pilot 的路由 activation——即不存在 q，R3 跨项目红例在首站没有对象。这是时间点读取，不是发布时 prepare/verify 的证明；首站 R3 证据须在候选窗口重取。“无 Claude 绑定”也不等于旧 Codex 交接已结清：enabled/enabled 那条的写者、回执与正式结清要求本复审没有核，留给发布线按实际 schema 核对；若正式切换需要操作，那是切换前置，本复审未在生产关闭或迁移任何记录。

补记（协调者的核验，本复审未独立核对）：协调者 19:48 CST 的两条状态（msg_e718ff63291d、msg_15fe41856303，发给首站预演线与另一条 dispatch）记 owner 已于 19:47 回复「同意结清旧试点」，入站记录已只读核验；授权只含受支持的旧试点结清、保留全部历史与不明投递，产品关闭动作、长回合与回退仍未验收，生产未执行，发布工具仍按全链真实性校验、不得把授权当实际结清。这不改变上面的读法：授权 ≠ 已结清，结清与否以发布线按实际 schema 的核对为准。

整合线复核（msg_3c459b1e04fb，按 2909659 代码只读，本复审未独立核）：上面 6 行满足现行 Core 校验——频道条件（contract.mjs:246-247）、前五行 blocked/closed、各一条带 dispatchId 的 admitted 来源、深度 0→5 递增——enabled/enabled 那条是链尾的现行路由。深度 5 能否由受支持的受信写者写成 closed，整合线同样只按代码推得（contract.mjs:188-199、327-342），没有在真实产品路径上走过，记为待核，由整合线另查产品的可支持关闭入口。上面的 6 行数据是 19:37:05 CST 的时间点读取，整合线只把它当作链感知结清隔离样本的形态引用（样本内自造）。

适用范围：首站继续预演的前提是发布时的 prepare/verify 再证同一组事实——`claudeLedgerId` 为 null 或等于 Core 记录的固定身份；claudeRoutingSelection 不存在或只点名目标；除目标外没有任何项目带 Claude 路由的 activation / enrollment / claim（含历史的）；且正式 fallback 对缺失 / 失配先拒绝，后者在 2909659 的 B R3（十拒绝）与 C 成对（四拒绝）上都量到，拒绝点在 activatePlugin 之前。若某站点存在无可证保护的 q，拒该站点发布。四条 R3 红例保留为普通入口（A′）的产品证据，不是对 q 红证的关闭，也不是对其他项目的全局限制。宿主 pin 以本机已安装的 1.4.280 为准，Orca 升级则 assertHost 的 pin 要重取。

## 三类

- 可提前跑通：以上全部，都在隔离副本上（基线 G2、发布层 B 各树、A′ 各树、C 普通与成对、82014e8 样本与探针、2909659 全套复验）。
- 必须等最终候选 SHA：候选的普通 dist 与成对包各重跑 C（7 + 7）；B 五例；A′；82014e8 修订后三处的复审。
- 实际阻断：真实宿主上 seal / seal-rollback / reconcile / 补回执一次没跑（发布器夹具停在 assertHost 的宿主 pin，补丁前后同样 0/2）；真实 loader 下没有真实入站，旧 claim 被拒、新来源被围栏只在 A′ / B 量到；真实 ST 不在本线重跑。

## 复跑命令

从被测树的隔离副本运行（真实 `node_modules` 副本，不是符号链接；`scripts/build.mjs` 的依赖边界检查会拒符号链接）：

```sh
# A′（产品入口进程内）
node --test --test-concurrency=1 test/claude-r280-rollback-review.test.mjs
# B（发布入口作进程）；R280_TREE_LABEL 只用于用例名与诊断
R280_TREE_LABEL=2909659 node --test --test-concurrency=1 --test-name-pattern="^B " test/claude-r280-rollback-review-fallback-record.test.mjs
# C 普通入口 dist（::product 断言窄修：damaged 且字节不变；::release 只记录）
R280_KEPT_DIR=/tmp/r280rr/kept-c8 R280_ORDINARY_DISTS="/tmp/r280rr/dist-2909659::product" \
  node --test --test-concurrency=1 --test-name-pattern="^C: the ordinary" test/claude-r280-rollback-review-fallback-record.test.mjs
# C 成对回退入口
R280_KEPT_DIR=/tmp/r280rr/kept-pair8 R280_PAIRED_ENTRY=1 \
  node --test --test-concurrency=1 --test-name-pattern="^C: the paired" test/claude-r280-rollback-review-fallback-record.test.mjs
```

C 需要 `/Applications/Orca.app`（1.4.280）与本机的 Claude Code CLI；`test/fixtures/installed-loader-lab.mjs` 写 seatbelt profile 并跑真实 loader。套件争用 owner，务必 `--test-concurrency=1`，同机并发时会出现 owner_busy。用例按 `src/managed-claude-routing.mjs` 是否含 `composeManagedClaudeRouting` 检测 33b1a4c，按 `src/main.mjs` 是否含 `claudeLedgerGuarded` 检测 42b3392，同一文件可在标记前后的树上运行。

## 限制与未量

完整合法结构的原地改写不在本复审内（已知信任边界）。基线上非库文件被原地改写的两次（run5、run6）没有定位到写者，run8 / 9 / 10 的六次都没有再现。C 层的端点数是采样记录。82014e8 的两处反例等修订后的 SHA 复审。生产未动。
