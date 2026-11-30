# Claude 私聊路由（owner pilot 交接）发布说明

状态：开发预览。适用于提交链 6427ce5 → 2905fe5 → aa9b110 → 9df8aed → b9c681d → 33bbd2e（分支 `shuli/claude-feishu-product`）；未推送、未部署。测试环境见第 8 节。

本说明只覆盖 owner pilot 锚项目的 Claude 私聊路由（下称「该路由」）及其账本身份、撤回与围栏。群聊路由与其他项目的收发不在范围内，除第 6 节指出的情形外行为不变。

## 1. 权限与数据位置

| 对象 | 位置 | 说明 |
|---|---|---|
| Core 记录 `claudeLedger` | `state.json` 顶层键 | 版本 1；形状即阶段：`blocked` / `intent` / `fixed`（第 2 节）。只由可信组合在 Core 事务内写入；历史只追加、跨写携带、记录永不消失。 |
| 账本 | `<数据目录>/managed-claude.sqlite` | 可写打开后权限 0600。该路由的来源认领（`claude_dm_sources`）、围栏（`claude_fenced_sources`）、撤回结算（`claude_withdrawn_turns`）、受管轮次与投递（`managed_turns`、`managed_deliveries` 等）都在这里。 |
| 临时账本 | 同目录 `managed-claude.sqlite.<uuid>.tmp` | 排他创建（`wx`，0600），只在发布前存在。 |
| 物理身份 `fileId` | `sha256(dev/ino/birthtimeNs)` | 只有常规文件才有；目录、符号链接、ino 或 birthtime 为 0 的文件系统上没有身份，不能被固定。 |

## 2. 创建顺序与崩溃恢复

账本从不描述自己：`state.json` 的 `claudeLedger` 记录说明路径上的哪个文件是本站点创建的。顺序固定为：

1. **意图**（`intent`）：Core 先持久化创建意图，再动文件。
2. 同目录排他创建临时账本，建表、fsync，把它的物理身份记入 Core。
3. 非覆盖原子发布（硬链接到正式路径，已存在则拒绝），对照记录校验，删除临时名，再在 Core 事务内**固定**身份（`fixed`）——之后才有路由以写方式打开它。

重启后的恢复只认记录：

| Core 阶段 | 路径上的文件 | 结果 |
|---|---|---|
| 无记录（未登记站点） | 任意 | 普通入口行为不变；交接组合见第 3 节 `untrusted` / 创建。 |
| `intent`，尚未记录临时账本 | 无 | 交接组合重新创建临时账本并继续。 |
| `intent`，已记录临时账本 | 无，临时账本仍在它的名字下且身份一致 | 继续发布并固定。 |
| `intent`，已记录临时账本 | 就是记录的文件 | 只补固定（补固定前先只读校验结构；已损坏则为 `claude_handover_ledger_damaged`，记录保持意图）。 |
| `intent`，已记录临时账本 | 其他文件 | `claude_handover_ledger_replaced`；无临时账本记录时为 `claude_handover_ledger_unconfirmed`。 |
| `intent`，已记录临时账本 | 临时账本不在它的名字下 | `claude_handover_ledger_unconfirmed`：保留为证据，原地不创建任何东西。 |
| `fixed` | 身份一致，且文件仍是一份完好的本产品账本（只读校验：非空、SQLite 文件头、`user_version = 6`、构造器建的全部表、`integrity_check` 为 ok） | 可打开：装配组合先只读校验再以写方式打开；残余读者只读。 |
| `fixed` | 身份一致，但文件不再是一份完好的账本（同一文件被清空为零字节、截断、写入垃圾、权限不可读、换成别的 schema） | `claude_handover_ledger_damaged`（`detail.reason`：`empty` / `not_a_database` / `unreadable` / `schema` / `integrity`）；**不调用会初始化/迁移的读写构造器**，不修改、不创建。 |
| `fixed` | 缺失或不是记录的文件 | `claude_handover_ledger_replaced`；不采纳、不删除、不创建。 |
| `blocked` | 任意（包括路径已空） | `claude_handover_ledger_blocked`；只追加新的不同观察（上限 64 条），永不解除。 |

只有交接组合（带生效交接记录）能创建账本或记录未验证文件；其他组合只对照记录。

## 3. 拒绝码与处置

| 拒绝码 | 含义 | 处置 |
|---|---|---|
| `claude_handover_ledger_untrusted` | 路径上有 Core 从未验证过的文件（旧账本或外来文件）。同次写入 `blocked` 观察：物理身份、是否本产品的账本、是否为空、一次 sha256。 | 见下「阻塞」。 |
| `claude_handover_ledger_blocked` | 路径被 Core 记录阻塞。 | **永久，产品内无出口**；把原文件放回或清空路径都不解除。需要授权的恢复流程（本次未实现）。记录点名的项目的私聊来源不走普通路径（第 6 节）；其他项目照常。 |
| `claude_handover_ledger_pending` | Core 持有创建意图，只有交接组合能继续；或记录身份的 Core 事务未提交。 | 重启后由交接组合继续；普通入口不动它。 |
| `claude_handover_ledger_unconfirmed` | 记录的临时账本不在它的名字下（保留为证据），或路径上出现未记录的文件。 | 产品内无出口；不删除任何文件。 |
| `claude_handover_ledger_replaced` | 已固定的身份与路径上的文件不一致（路径为空也算：同一个文件不在原位）。 | **出口：把原文件放回原路径**——必须是同一个物理文件（同一文件系统内移动保留 inode 与 birthtime）；字节相同的副本、备份恢复件都不算。原文件已删除则产品内无出口。路径为空期间点名项目的私聊同样按记录围栏（第 6 节）。 |
| `claude_handover_ledger_damaged` | 身份一致（同一个文件），但只读结构校验失败：`empty`（零字节）、`not_a_database`（不是 SQLite 文件）、`unreadable`（打不开，如权限 000）、`schema`（`user_version` 不是 6，或缺表）、`integrity`（`integrity_check` 不通过）。 | **出口：把原内容写回同一个文件**（同 inode；身份校验先过，结构校验过了即恢复，重投递仍是 `duplicate`、不会重跑），或恢复文件的可读权限。出口之前：路由只隔离 Core 点名的项目（装配被拒、路由挂起、撤回以同一码拒绝），其他项目照常；路径上的文件一个字节不改，也不在原地初始化为新账本（新账本没有旧认领，已答来源会重跑——这正是本码要挡住的）。 |

被拒的组合只隔离该路由：其他项目的收发与 Core 写入照常（`test/claude-routing-entry.test.mjs` D1/D2/D4；没有组合、只有记录时 D3/D5/D6）。

## 4. 未知投递：人工对账路径

**触发。** 撤回（`withdraw-owner-pilot-claude-handover`）在停止任何东西之前先做只读预检；发现回复的投递处于 `sending` 或 `uncertain` 即拒绝，码 `claude_handover_send_unconfirmed`。已结束为 `uncertain` 的投递在第一道预检命中：立即拒绝、零等待、在途轮次不被切断；等待期内新出现的未知在第二道预检命中：同样拒绝，路由继续服务。拒绝不改交接记录、不退役绑定、不重发。诊断行列出每条未知投递的来源、尝试 ID 与状态，以及被留在原地的轮次：

```
[Cingcing] Claude 私聊撤回被拒（claude_handover_send_unconfirmed）：项目 <p> 的路由与交接记录未变，…；未知投递 N：来源 <sourceKey>（尝试 <attemptId>，状态 <state>）；…；本次未结清轮次 M：…，保持保护直到对账
```

面板 `ownerPilotClaudeRouting.unconfirmed` 给出同类计数。**产品内没有对账命令**；`inspect-outbound` 只核对 Core 里普通路径的外发消息，不覆盖该路由的账本。

**人工步骤（运营在站点上执行，全部只读，直到授权恢复流程落地）。**

1. 从拒绝对象或诊断行取得每条未知投递的 `sourceKey`、`turnId`、`outboxId`、`attemptId`、`state`。
2. 以只读方式打开账本，查 `managed_deliveries` 中 `outbox_id = outboxId` 的行：`attempt_id`、`attempted_at`、`state`、`blocked_code`、`receipt_json`（只有 `sent` 才有）。一次投递至多一个尝试：不同的尝试 ID 会被账本以 `attempt_conflict` 拒绝，同一 ID 重入不再发送。
3. 取**权威回执**：飞书侧该目标会话中以 `uuid = outboxId` 创建的消息（发送请求带 `uuid: outboxId`，见 `src/managed-outbound-sender.mjs`）。回执必须同时关联：同一 `outboxId`、同一目标会话、创建时间与 `attempted_at` 一致。本地日志、模型输出、用户截图都不是权威回执。
4. 得证：记录回执，交授权恢复流程处理（产品外；本次未实现写入权威回执的入口，得证之前与之后撤回都会继续被拒，这是已知限制）。
5. 无法得证：**继续保护**——交接记录与其围栏不变，该项目的私聊来源不执行、不重放，面板 `unconfirmed` 持续可见；其他项目照常服务（隔离只在该路由）。

**禁止**：重发回复、强行把投递标成已送达、删除或改写账本、清空 `claudeLedger` 记录。任何一项都会让一个未知的投递变成「看起来已回答」。

## 5. 信任边界

- 完整性检查只有三处，且都是**身份**检查，不是内容证明：`assertLedgerFile`（lstat 的 dev/ino/birthtimeNs 与打开时比对）、Core 记录的 `fileId` 比对、`blocked` 观察时的一次 sha256（只记录，之后不再校验）。
- 身份之上有一道**结构**检查（`claudeLedgerStructure`，只读）：Core 已固定且身份一致时，任何读者（更不用说读写构造器）打开之前，先只读打开同一个文件，要求它非空、是 SQLite 文件、`user_version = 6`、有构造器建的全部表、`integrity_check` 为 ok；任一失败即 `claude_handover_ledger_damaged`，**会初始化空文件、会迁移的读写构造器不会被调用**（零字节文件能以只读方式打开且 `integrity_check` 为 ok，所以大小、版本与表集合的检查不可省）。它运行在三处：装配组合（`ensureClaudeLedger` 的 `fixed` 阶段与补固定之前）、残余读者打开之前、撤回的写者打开之前。
- 结构检查仍然**不是内容证明**，因此**不防原地篡改**：有写权限的进程以合法结构改写账本内容（inode 不变、schema 完整，例如删掉认领行）不会被发现。账本与数据目录的文件权限仍是这条边界的前提。两处已知口径：`user_version` 不是 6 的账本（更新的或更旧的 schema）被拒绝为 `damaged`（`schema`）而不是原地迁移——将来 schema 变更必须同步扩展这项校验；路由已打开账本之后文件再损坏，不在打开时校验之内。
- 物理身份依赖文件系统：不提供 birthtime 的文件系统上无法固定身份（`claude_handover_ledger_pending`）。
- 残余读者只读：`readOnly` 打开（不 chmod、不建表、不迁移、不写一字节）；只读审计前后 `user_version`、表集合、文件字节不变（`test/claude-pilot-handoff.test.mjs`、`test/claude-routing-entry.test.mjs`）。
- 备份恢复件是另一个物理文件，Core 已有记录的站点不采纳（第 7 节）。

## 6. 普通入口与 Core 记录

- Core **无记录**的站点：普通入口行为不变。
- Core **有记录**（任一阶段）且没有读者能打开路径（`replaced` / `blocked` / `pending` / `damaged`）：普通入口不打开、不创建、不采纳；Core 记录点名的项目（`history[].handover`、`intent.handover`，及交接在效的项目）的**全部私聊来源**不走普通路径——`ignored`，不重放、不写文件；其他项目照常；一行诊断带拒绝码与点名项目。**Core 记录先于文件存在性决定**：路径为空（固定库被删、blocked 文件被移走、意图下尚无文件）不是「从未有账本」的证据——一个运行过、关机、又删了账本的站点与从未有过账本的站点看起来一模一样——所以同样的 record-only 围栏照常生效，原处不建库、不写一字节（`test/claude-routing-entry.test.mjs` D5 固定库被删、D6 blocked 文件被移走且为回退入口形状；原文件放回原路径后，重投递仍 `ignored`、新来源照常）。这一判定在读者工厂 `openManagedClaudeClaims` 内，普通、atomic、回退与挂起路由全部复用；两个入口的门只问「路径上有文件或 Core 有记录」，挂起路由不再以文件存在性判定。未登记且无文件的站点照旧（没有残余，不加载路由模块）：

```
[Cingcing] Claude 私聊账本未被打开（<code>）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（<p>）的私聊暂不走普通路径，其他项目照常。
```

- Core 已固定、身份一致、结构完好：普通入口先只读校验结构，再以只读方式读取旧认领，用于拒绝重投递。身份一致但结构损坏（`damaged`）：同上一条——不打开（零字节文件不会被读写构造器原地初始化为新账本），点名项目的私聊来源不走普通路径，其他项目照常（`test/claude-routing-entry.test.mjs` D3）；原内容写回同一个文件后，重投递仍被拒绝、新来源照常服务。
- 范围取舍（有意）：没有读者时围栏按**项目**而不是按会话——Core 记录点名的项目的全部私聊来源（不限于锚点会话）都不走普通路径，因为无法逐条分辨哪些来源曾被认领；代价是出口之前该项目的全部私聊都是 `ignored`。

## 7. 撤回：计数与口径

| 计数 | 来源 | 含义 |
|---|---|---|
| `abandoned` | `claude_withdrawn_turns` 行数 | 撤回结清为「未回答」的轮次：被停止切断的，或回复可证从未尝试发送的。**按项目累计，跨撤回周期不重置**；只数轮次。 |
| `neverServed` | `claude_fenced_sources` 中 `reason = 'withdrawn_before_turn'` | 已认领、且账本正向证明从未启动的来源：没有派发行，或派发行无 launch、无 session、带拒绝码，且没有轮次行。有 launch 的不算。这种来源是在一个被撤回切断的轮次之后到达路由的：入队时尚未认领（认领在其自身轮次开始时写入，即切断之后的宽限期内），派发在任何 launch 之前被拒。**原认领保持**：重投递在绑定存活时 `duplicate`、退役后 `ignored`，从不重放；没有恢复同一 ID 的路径。入口对它的回执只是 `received`（严格 ACK 形状不变，`received` 只表示收到）；「从未执行」由账本（标记行、无轮次）与面板的 `neverServed` 计数辨出，与 `abandoned`（被切断的轮次）分列（`test/claude-pilot-handoff.test.mjs`）。经真实 ingress，轮次进行中到达的第二个来源在传输宿主排队（宿主一次只投递一个父回调），不进入路由，撤回后走普通路径并执行——此时没有 `neverServed`，只有被切断轮次的 `abandoned`（`test/claude-handover-window.test.mjs` W8）。 |
| `unserved` | `claude_fenced_sources` 中 `reason = 'transport_terminated'` 且未认领 | 被终止的传输从未服务过的来源。 |
| `fenced` | `claude_fenced_sources` 全部 | 被挡在轮次之外的来源。 |
| `unconfirmed` | `managed_deliveries` 中 `sending` / `uncertain` 的回复 | 让撤回拒绝的未知投递（第 4 节）。 |

词汇：`uncertain`（`managed_turns.status` / `managed_deliveries.state`，原因 `physical_stop_unreconciled`：物理停机后无法对账）与 `interrupted`（结算行 `kind`）指同一事件的两面——被停止切断的轮次在 `managed_turns` 里是 `interrupted`（从未提交）或 `uncertain`（已提交、结果不明），在结算表里都是 `interrupted`。

其他拒绝码：`claude_handover_turn_in_flight`（停止后第二道 30 秒界内链仍未静：记录不改、不结清、不重发）；`claude_handover_drain_unconfirmed`（结算审计发现未停止的 launch、未释放的 writer，或写入后复审仍有剩余）；`claude_handover_ledger_damaged`（固定账本结构损坏时的撤回：挂起的路由以账本自己的拒绝码拒绝，`detail.phase = fixed`，记录不改——原内容写回同一个文件后，恢复的决定重新装配，撤回即结清，`test/claude-handover-window.test.mjs` W4）。

## 8. 测试环境

macOS 27.0（Darwin 27.0.0）、Node v25.2.1（`node:sqlite`）；各套件串行运行（`node --test --test-concurrency=1 test/<suite>.test.mjs`），全部使用隔离的临时目录与临时账本、回环模型，不调用真实飞书或 GLM。D1 窄修（Core 记录先于文件存在性，第 6 节）之后的数字：claude-pilot-handoff 13/13、claude-routing-entry 14/14（D1–D6）、claude-handover-window 21/21（含 W4/W8）、claude-ledger-identity 15/15、conversation-store 13/13、claude-managed 15/15、claude-handover-switch 4/4、claude-handover-boundary 2/2、claude-handover-proposal 2/2、owner-pilot-claude-handover-entry 3/3、owner-pilot-claude-handover 3/3、claude-atomic-host 5/5、claude-atomic-suspend 3/3、owner-pilot-pair-bundle 2/2、claude-live-credential 8/8、plugin-owner-integration 54/54、runtime-ws-attempt 47/47；`npm run check` 通过。没有在真实飞书或生产数据上运行。

## 9. 升级、备份与回退

- **升级**：没有既有表的 schema 变更；`claudeRouting` 块的表只在可写打开时创建（与此前一致）。Core 记录在该站点第一次交接组合时写入；未登记站点升级后行为不变。
- **备份**：`state.json` 与 `managed-claude.sqlite` 必须成对备份。**从备份恢复的账本是另一个物理文件**（复制产生新的 inode 与 birthtime），Core 已有记录的站点不采纳它（`claude_handover_ledger_replaced`）——这是设计，不是故障。原文件仍在时，把原文件移回原路径即恢复。同一文件被原地清空或截断不是 `replaced` 而是 `damaged`：把原内容写回**同一个文件**即恢复（身份不变，结构校验过了即可打开）；从备份复制回来仍是另一个文件。
- **回退**：按 [releasing.md](releasing.md) 的配对回退流程。回退到不认识 `claudeLedger` 的版本时，旧版本没有身份校验，按其原有行为打开路径上的账本——身份保护在回退期间不生效；旧版本是否原样携带未知的顶层键，须在回退包上验证（本次未验证）。

## 10. 已知限制（未关）

1. 未知投递没有产品内出口，只有第 4 节的人工对账路径。
2. `blocked` 永久，产品内无出口；原文件放回也不解除。
3. 原账本被删除后产品内无出口；备份副本不被采纳。
4. 身份检查与结构检查都不防以合法结构原地篡改内容；`user_version` 不是 6 的账本被拒绝为 `damaged` 而不是迁移（第 5 节）。
5. `abandoned` 按项目累计，不区分撤回周期。
6. 被标为未服务的排队来源没有恢复同一 ID 的路径（按裁定不扩）。
7. K1/K2（停机围栏）没有独立用例。
8. 经真实 ingress，传输宿主一次只投递一个父回调：轮次进行中到达的第二个来源在宿主排队，不进入路由，撤回后走普通路径（W8）。宿主的父回调截止固定为 60 s，而路由的入口回调跨越整个轮次——轮次超过 60 s 会以 `callback_timeout` 围栏宿主；周期传输检查不替换这道围栏（单列发现，本次不改）。
